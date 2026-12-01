import { issueAccess, requiresEmail2fa } from '../lib/email-2fa.mjs';
import { temporaryExpired } from '../lib/credentials.mjs';
import { PRIVACY_VERSION, PRIVACY_HASH } from '../lib/privacy.mjs';
import { randomUUID, randomBytes, scryptSync } from 'node:crypto';
import { profiles } from '../lib/profiles.mjs';
import { command, audit } from '../lib/store.mjs';
import { sameOrigin, checkPassword, verify } from '../lib/auth.mjs';
import { recoveryGrant, clearRecoveryCookie } from '../lib/password-recovery.mjs';
import { authenticatorSettings } from '../lib/authenticator.mjs';
const cookie=(req)=>(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('artimex_session='))?.slice(16);
export default async function handler(req,res) {
 res.setHeader('Cache-Control','no-store');
 const securityStatus=req.method==='GET'&&new URL(req.url||'/api/account','https://portal.local').searchParams.get('action')==='authenticator-status';
 if(req.method!=='POST'&&!securityStatus) return res.status(405).json({error:'Method not allowed.'});
 if(!sameOrigin(req)) return res.status(403).json({error:'Request origin not allowed.'});
 if(process.env.PORTAL_ACCOUNTS_ENABLED!=='true') return res.status(503).json({error:'Account provisioning is not enabled yet.'});
 try {
 if(securityStatus||String(req.body?.action||'').startsWith('authenticator-'))return await authenticatorSettings(req,res);
 if(req.body?.action==='change-password') {
  const data=verify(cookie(req));
  const user=data?.type==='password_change'&&(await profiles()).find(u=>u.email===data.email&&u.active!==false);
  if(!user||requiresEmail2fa(user.email)&&data.mfa!==true) return res.status(401).json({error:'Sign in again with your temporary password.'});
  const raw=await command('GET','portal:account:'+user.email),stored=raw&&JSON.parse(raw);
  const recovery=data.recovery?await recoveryGrant(data):null;
  if(!stored||stored.passwordless||stored.version!==data.version||(data.recovery?!recovery:!stored.mustChangePassword||temporaryExpired(stored))) return res.status(401).json({error:'Temporary password expired or already used.'});
  if(stored.authenticatorId&&!data.recovery&&data.authenticatorId!==stored.authenticatorId)return res.status(401).json({error:'Sign in again with your temporary password.'});
  const acknowledgment=req.body.privacyAcknowledgment;
  const spanish=req.headers['x-portal-language']==='es';
  if(acknowledgment?.acknowledged!==true||!['en','es'].includes(acknowledgment?.language))return res.status(422).json({code:'PRIVACY_ACK_REQUIRED',error:spanish?'Reconozca la recepción del aviso de privacidad antes de activar la cuenta.':'Acknowledge receipt of the privacy notice before activating the account.'});
  if(acknowledgment.version!==PRIVACY_VERSION||acknowledgment.hash!==PRIVACY_HASH)return res.status(409).json({code:'PRIVACY_NOTICE_UPDATED',error:spanish?'El aviso ha cambiado. Lea la versión actual y marque la casilla de nuevo.':'The notice has changed. Review the current version and check the acknowledgment again.'});
  const password=req.body.newPassword;
  if(typeof password!=='string'||password.length<12||password.length>256) return res.status(400).json({error:'Choose a new password of 12–256 characters.'});
  if(checkPassword(password,stored)) return res.status(400).json({error:data.recovery?'Choose a password different from your current password.':'Choose a different password from your temporary password.'});
  const salt=randomBytes(16).toString('hex'),version=randomUUID();
  const noticeKey='portal:privacy:'+user.email,versionKey=noticeKey+':'+PRIVACY_VERSION;
  const [previous,previousVersion]=await Promise.all([command('GET',noticeKey),command('GET',versionKey)]);
  const at=new Date().toISOString(),context=access(req);
  const acknowledgmentRecord={email:user.email,version:PRIVACY_VERSION,noticeHash:PRIVACY_HASH,language:acknowledgment.language,acknowledgedAt:at,firstAcknowledgedAt:previousVersion?JSON.parse(previousVersion).firstAcknowledgedAt:at,method:data.recovery?'password_recovery':'temporary_password_activation',...context};
  const event=JSON.stringify({id:randomUUID(),at,type:'password_changed',email:user.email,restaurant:user.restaurant||'',privacyAcknowledgment:{version:PRIVACY_VERSION,noticeHash:PRIVACY_HASH,language:acknowledgment.language,acknowledgedAt:at}});
  const changed=await command('MULTICAS',[
   {key:'portal:account:'+user.email,expected:raw,value:JSON.stringify({salt,hash:scryptSync(password,salt,64).toString('hex'),version,mustChangePassword:false,...(stored.authenticatorId?{authenticatorId:stored.authenticatorId}:{})})},
   {key:noticeKey,expected:previous,value:JSON.stringify(acknowledgmentRecord)},
   {key:versionKey,expected:previousVersion,value:JSON.stringify(acknowledgmentRecord)},
   ...(recovery||[])
  ],event);
  if(!changed)return res.status(409).json({error:'Account already changed. Please sign in again.'});
  await audit('privacy_acknowledged',user,{version:PRIVACY_VERSION,noticeHash:PRIVACY_HASH,language:acknowledgment.language,...context}).catch(()=>{});
  if(data.recovery) {
   // Rotate the account version first; notification failure must not undo the reset.
   try{await command('SENDRECOVERY',user.email,'',spanish?'es':'en','changed');}catch{await audit('password_recovery_notification_failed',user).catch(()=>{});}
   await audit('password_recovery_completed',user,context).catch(()=>{});
   res.setHeader('Set-Cookie',[clearRecoveryCookie(),'artimex_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0','artimex_email_challenge=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0']);
   return res.status(200).json({passwordReset:true});
  }
  await audit('login',user,context).catch(()=>{});
  return await issueAccess(req,res,user,version,false,data.mfa===true,data.authenticatorId);
 }
 const email=typeof req.body?.email==='string'?req.body.email.trim().toLowerCase():'';
 const emailLogin=req.body?.action==='email-login';
 if(!email||email.length>254||!emailLogin&&(typeof req.body.password!=='string'||req.body.password.length>256)) return res.status(401).json({error:'Incorrect email address or password.'});
 const window=Math.floor(Date.now()/600000);
 const rate=await command('INCRTTL',`portal:rate:${email}:${window}`,660);
 const ip=String(req.headers['x-vercel-forwarded-for']||req.headers['x-forwarded-for']||'unknown').split(',')[0].trim().slice(0,100);
 const ipRate=await command('INCRTTL',`portal:ip:${ip}:${window}`,660);
 if(rate>10||ipRate>100) return res.status(429).json({error:'Too many attempts. Try again in 10 minutes.'});
 const user=(await profiles()).find(u=>u.email===email&&u.active!==false),raw=user&&await command('GET','portal:account:'+email),stored=raw&&JSON.parse(raw);
 if(emailLogin) {
  if(!stored?.passwordless||stored.mustChangePassword)return res.status(401).json({error:'Email sign-in is not available for this account. Use your password or contact IT.'});
  return await issueAccess(req,res,user,stored.version,false);
 }
 if(stored?.passwordless) return res.status(401).json({code:'EMAIL_SIGN_IN_REQUIRED',error:'This account uses an email code instead of a password. Select Send sign-in code to continue.'});
 if(!stored||!checkPassword(req.body.password,stored)||(stored.mustChangePassword&&temporaryExpired(stored))) {
  await audit('login_failed',user||{email},access(req));return res.status(401).json({error:'Incorrect email address or password, or temporary password expired.'});
 }
 if(!requiresEmail2fa(user.email)&&!stored.authenticatorId)await audit(stored.mustChangePassword?'temporary_login':'login',user,access(req));
 return await issueAccess(req,res,user,stored.version,stored.mustChangePassword);
 } catch {return res.status(503).json({error:'Account service unavailable. Contact Artimex.'});}
}

function access(req){return {ip:String(req.headers['x-vercel-forwarded-for']||req.headers['x-forwarded-for']||'').split(',')[0].trim().slice(0,100),agent:String(req.headers['user-agent']||'').slice(0,240)};}

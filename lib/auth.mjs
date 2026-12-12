import {SignJWT,jwtVerify} from 'jose';
// Dashboard hosts allowed to sign in. FACTORY_ORIGINS is a comma-separated list such as
// "https://factory.example.com"; Vercel's production domain is the fallback.
export function origins(){
 const list=(process.env.FACTORY_ORIGINS||process.env.VERCEL_PROJECT_PRODUCTION_URL||'').split(',');
 return list.map(s=>s.trim()).filter(Boolean).map(s=>new URL(s.includes('://')?s:'https://'+s).origin);
}
export function dashboardOrigin(req){
 return origins().find(o=>new URL(o).host===req.headers.host)||null;
}
export const callbackFor=dashboardOrigin=>dashboardOrigin+'/api/auth/callback';
export const googleEnabled=()=>Boolean(process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET && process.env.FACTORY_SESSION_SECRET && process.env.FACTORY_OWNER_EMAIL);
const flowParts=['flow','flow-2','flow-3'];
export function flowCookies(token,age){
 const parts=token.match(/.{1,3800}/g) || [];
 if(parts.length>flowParts.length)throw new Error('Sign-in flow exceeds cookie capacity');
 if(parts.length===1)return cookie('flow',token,age);
 if(parts.length)parts[0]='~'+parts[0];
 return flowParts.map((name,i)=>cookie(name,parts[i]||'',parts[i]?age:0));
}
const key=()=>new TextEncoder().encode(process.env.FACTORY_SESSION_SECRET);
export const cookie=(name,value,age)=>`__Host-factory_${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
export function sign(payload,kind,expiry,issuer){
 return new SignJWT(payload).setProtectedHeader({alg:'HS256'}).setIssuer(issuer).setAudience(kind).setIssuedAt().setExpirationTime(expiry).sign(key());
}
export async function verify(req,kind,issuer=dashboardOrigin(req)){
 if(!googleEnabled()||!issuer)return null;
 const entries=(req.headers.cookie||'').split(/;\s*/);
 const value=name=>{
  const prefix='__Host-factory_'+name+'=';
  return entries.find(s=>s.startsWith(prefix))?.slice(prefix.length)||'';
 };
 let token=value(kind);
 // Reassemble the signed JWT only when login explicitly marked it as split.
 if(kind==='flow'&&token.startsWith('~')){
  token=token.slice(1)+flowParts.slice(1).map(value).join('');
 }
 if(!token)return null;
 try{return (await jwtVerify(token,key(),{issuer,audience:kind,algorithms:['HS256']})).payload;}catch{return null;}
}

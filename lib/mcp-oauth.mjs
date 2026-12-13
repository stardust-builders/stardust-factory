import {createHash,randomUUID} from 'node:crypto';
import {promises as dns} from 'node:dns';
import {BlockList,isIP} from 'node:net';
import {jwtVerify} from 'jose';
import {neon} from '@neondatabase/serverless';
import {googleEnabled,sign} from './auth.mjs';

export const scope='factory:tickets';
export const chatgptClient='https://chatgpt.com/oauth/client.json';
export const isCimdClient=clientId=>/^https:\/\//i.test(clientId);
const chatgptRedirect='https://chatgpt.com/connector_platform_oauth_redirect';
export const resource=issuer=>issuer+'/api/mcp';
export const resourceMetadata=issuer=>issuer+'/.well-known/oauth-protected-resource/api/mcp';
export const oauthEnabled=()=>Boolean(googleEnabled() && process.env.FACTORY_DATABASE_URL);
export const ownerEmail=()=>process.env.FACTORY_OWNER_EMAIL?.toLowerCase();
const verifierPattern=/^[A-Za-z0-9._~-]{43,128}$/;
const digest=value=>createHash('sha256').update(value).digest('base64url');

async function tokenPayload(token,issuer,audience){
  if(typeof token!=='string'||token.length>8192)return null;
  try {
    const key=new TextEncoder().encode(process.env.FACTORY_SESSION_SECRET);
    return (await jwtVerify(token,key,{issuer,audience,algorithms:['HS256']})).payload;
  } catch { return null; }
}

export async function validAccessToken(token,issuer){
  if(!issuer||!oauthEnabled())return false;
  const grant=await tokenPayload(token,issuer,resource(issuer));
  return grant?.scope===scope && grant.email===ownerEmail();
}

const grantTypes=['authorization_code','refresh_token'];
const responseTypes=['code'];
const loopbackPattern=/^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]))(?::\d+)?(?=\/|\?|$)/i;
// Client IDs are embedded in signed intents and grants.
const maxClientId=4500;
const metadataLimit=10*1024;
const subset=(values,allowed)=>Array.isArray(values)&&values.every(value=>allowed.includes(value));
const clientName=value=>typeof value==='string'?value.replace(/[\p{Cc}\p{Cf}]/gu,'').trim().slice(0,100):'';

export function publicOAuthHeaders(res,method){
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Methods',method+', OPTIONS');
  res.setHeader('Access-Control-Allow-Headers','Content-Type');
}

function parseUrl(value){
  if(typeof value!=='string'||value.length>2048||!/^https?:\/\/[^/\\?#]/i.test(value)||
     /[\s\p{Cc}\\#]/u.test(value)||/^https?:\/\/[^/?]*@/i.test(value))return null;
  try { return new URL(value); } catch { return null; }
}

function validRedirects(uris){
  return Array.isArray(uris)&&uris.length>=1&&uris.length<=5&&uris.every(uri=>{
    const url=parseUrl(uri);
    return url&&(url.protocol==='https:'||loopbackPattern.test(uri));
  });
}

function matchesRedirect(uris,value){
  const url=parseUrl(value);
  if(!url)return false;
  if(uris.includes(value))return true;
  if(!loopbackPattern.test(value))return false;
  // Compare the original strings after removing only the loopback port.
  const withoutPort=uri=>uri.replace(loopbackPattern,'$1');
  return uris.some(uri=>withoutPort(uri)===withoutPort(value));
}

export async function registerClient(metadata,issuer){
  const {redirect_uris,client_name,grant_types,response_types,token_endpoint_auth_method}=metadata;
  if(!validRedirects(redirect_uris))return {error:'invalid_redirect_uri'};
  if((client_name!==undefined&&typeof client_name!=='string')||
     (token_endpoint_auth_method!==undefined&&token_endpoint_auth_method!=='none')||
     (grant_types!==undefined&&!subset(grant_types,grantTypes))||
     (response_types!==undefined&&!subset(response_types,responseTypes)))return {error:'invalid_client_metadata'};
  const claims={redirect_uris,client_name:clientName(client_name)};
  const client_id=await sign(claims,'mcp-client','365d',issuer);
  if(client_id.length>maxClientId)return {error:'invalid_client_metadata'};
  return {client_id,...claims,grant_types:grantTypes,response_types:responseTypes,
    token_endpoint_auth_method:'none',client_id_issued_at:Math.floor(Date.now()/1000)};
}

// Enforce public addresses at connection time so DNS rebinding cannot reach private services.
const nonPublic=new BlockList();
for(const [address,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])nonPublic.addSubnet(address,prefix);
for(const [address,prefix] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]]){
  nonPublic.addSubnet(address,prefix,'ipv6');
}
const globalIPv6=new BlockList();
globalIPv6.addSubnet('2000::',3,'ipv6');
// Resolve and check the host before fetching. The built-in fetch accepts no custom connection logic, so a
// DNS-rebinding race remains; the response is never returned to the caller and must be a matching client document.
export const metadataDns={resolve:host=>dns.lookup(host,{all:true})};
async function assertPublicHost(host){
  const addresses=await metadataDns.resolve(host);
  const publicOnly=addresses.length>0&&addresses.every(({address,family})=>family===4?!nonPublic.check(address):
    globalIPv6.check(address,'ipv6')&&!nonPublic.check(address,'ipv6'));
  if(!publicOnly)throw new Error('No public metadata address');
}

async function fetchMetadata(clientId){
  await assertPublicHost(new URL(clientId).hostname);
  const response=await fetch(clientId,{redirect:'error',signal:AbortSignal.timeout(5000)});
  if(!response.body)return null;
  if(!response.ok)console.error('Factory MCP OAuth client metadata status',response.status);
  if(!response.ok||Number(response.headers.get('content-length'))>metadataLimit){
    await response.body.cancel();
    return null;
  }
  const chunks=[];
  let size=0;
  for await(const chunk of response.body){
    size+=chunk.byteLength;
    if(size>metadataLimit)return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function resolveClient(client_id,issuer){
  if(typeof client_id!=='string'||client_id.length>maxClientId)return null;
  if(!isCimdClient(client_id)){
    const claims=await tokenPayload(client_id,issuer,'mcp-client');
    if(!claims||!validRedirects(claims.redirect_uris))return null;
    return {client_id,client_name:claims.client_name,redirect_uris:claims.redirect_uris};
  }
  const url=parseUrl(client_id);
  if(!url||url.port||url.pathname==='/'||isIP(url.hostname.replace(/^\[|\]$/g,''))||
     !url.hostname.replace(/\.$/,'').includes('.')||url.hostname.replace(/\.$/,'').endsWith('.localhost')||
     !/^https:\/\/[^/?]+\//i.test(client_id))return null;
  try {
    const metadata=await fetchMetadata(client_id);
    if(metadata?.client_id!==client_id||!validRedirects(metadata.redirect_uris))return null;
    const method=metadata.token_endpoint_auth_method;
    const methods=metadata.token_endpoint_auth_methods_supported;
    const listsNone=Array.isArray(methods)&&methods.includes('none');
    if(!listsNone&&method!=='none'&&(method!==undefined||methods!==undefined))return null;
    if(client_id===chatgptClient){
      if(!(methods===undefined?method==='none':listsNone)||!metadata.redirect_uris.includes(chatgptRedirect)||
         !['authorization_code','refresh_token'].every(grant=>metadata.grant_types?.includes(grant))||
         !metadata.response_types?.includes('code'))return null;
      return {client_id,client_name:'ChatGPT',redirect_uris:[chatgptRedirect]};
    }
    return {client_id,client_name:clientName(metadata.client_name),redirect_uris:metadata.redirect_uris};
  } catch(error) {
    console.error('Factory MCP OAuth client metadata rejected',error.name,error.cause?.code||error.cause?.message||error.message);
    return null;
  }
}

export async function readIntent(intent,issuer){
  const claims=await tokenPayload(intent,issuer,'mcp-intent');
  return claims?.client_id&&claims.redirect_uri?claims:null;
}

export async function createIntent(query,issuer){
  const {client_id,redirect_uri,response_type,code_challenge_method,code_challenge,state}=query;
  if(response_type!=='code'||
     code_challenge_method!=='S256'||typeof code_challenge!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(code_challenge)||
     (state!==undefined&&(typeof state!=='string'||state.length>512))||
     (query.scope!==undefined&&query.scope!==scope)||(query.resource!==undefined&&query.resource!==resource(issuer))){
    return null;
  }
  const client=await resolveClient(client_id,issuer);
  if(!client||!matchesRedirect(client.redirect_uris,redirect_uri))return null;
  const intent=await sign({challenge:code_challenge,state,client_id,redirect_uri,client_name:client.client_name},
    'mcp-intent','10m',issuer);
  return intent.length<=8192?intent:null;
}

export async function authorizeIntent(intent,issuer,approve){
  const {client_id,redirect_uri,state,challenge}=intent;
  const callback=new URL(redirect_uri);
  for(const field of ['code','error','state'])callback.searchParams.delete(field);
  callback.searchParams.set('iss',issuer);
  if(state!==undefined)callback.searchParams.set('state',state);
  if(!approve){
    callback.searchParams.set('error','access_denied');
  } else {
    const code=await sign({challenge,client_id,redirect_uri,email:ownerEmail(),jti:randomUUID()},'mcp-code','90s',issuer);
    callback.searchParams.set('code',code);
  }
  return callback.toString();
}

async function consumeGrant(grant){
  const sql=neon(process.env.FACTORY_DATABASE_URL);
  const insert=async()=>{
    const rows=await sql`WITH expired AS (
      DELETE FROM factory_mcp_used_grants WHERE expires_at <= now()
    )
    INSERT INTO factory_mcp_used_grants (id, expires_at) VALUES (${grant.jti},to_timestamp(${grant.exp}))
    ON CONFLICT (id) DO NOTHING RETURNING id`;
    return rows.length===1;
  };
  try { return await insert(); }
  catch(error) { if(error.code!=='42P01')throw error; }
  // Serialize the initial table creation across concurrent serverless invocations.
  await sql.transaction([
    sql`SELECT pg_advisory_xact_lock(693121571)`,
    sql`CREATE TABLE IF NOT EXISTS factory_mcp_used_grants (
      id uuid PRIMARY KEY, expires_at timestamptz NOT NULL
    )`
  ]);
  return insert();
}

export async function exchangeGrant(form,issuer){
  const {grant_type,client_id,redirect_uri,code,code_verifier,refresh_token}=form;
  if(typeof client_id!=='string'||!client_id)return {error:'invalid_client'};
  if(form.resource!==undefined&&form.resource!==resource(issuer))return {error:'invalid_target'};
  if(form.scope!==undefined&&form.scope!==scope)return {error:'invalid_scope'};
  let grant;
  if(grant_type==='authorization_code'){
    if(typeof redirect_uri!=='string'||typeof code_verifier!=='string'||!verifierPattern.test(code_verifier)){
      return {error:'invalid_grant'};
    }
    grant=await tokenPayload(code,issuer,'mcp-code');
    if(grant?.redirect_uri!==redirect_uri||grant.challenge!==digest(code_verifier))return {error:'invalid_grant'};
  } else if(grant_type==='refresh_token'){
    grant=await tokenPayload(refresh_token,issuer,'mcp-refresh');
  } else {
    return {error:'unsupported_grant_type'};
  }
  if(!grant?.jti||grant.email!==ownerEmail()||grant.client_id!==client_id)return {error:'invalid_grant'};
  const [access,refresh]=await Promise.all([
    sign({email:grant.email,scope},resource(issuer),'1h',issuer),
    sign({email:grant.email,client_id,jti:randomUUID()},'mcp-refresh','30d',issuer)
  ]);
  if(!await consumeGrant(grant))return {error:'invalid_grant'};
  return {access_token:access,refresh_token:refresh,expires_in:3600,token_type:'Bearer',scope};
}

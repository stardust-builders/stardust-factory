import {dashboardOrigin} from '../../lib/auth.mjs';
import {oauthEnabled,publicOAuthHeaders,registerClient} from '../../lib/mcp-oauth.mjs';

export default async function handler(req,res){
  publicOAuthHeaders(res,'POST');
  if(req.method==='OPTIONS')return res.status(204).end();
  const issuer=dashboardOrigin(req);
  if(!issuer||!oauthEnabled())return res.status(404).end();
  if(req.method!=='POST')return res.status(405).end();
  const invalid=()=>res.status(400).json({error:'invalid_client_metadata'});
  if(!/^application\/json\s*(?:;|$)/i.test(req.headers['content-type']||''))return invalid();
  let body=req.body;
  try {
    if(Buffer.isBuffer(body)||typeof body==='string'){
      if(Buffer.byteLength(body)>16384)return invalid();
      body=JSON.parse(body.toString());
    }
    if(!body||typeof body!=='object'||Array.isArray(body)||Buffer.byteLength(JSON.stringify(body))>16384)return invalid();
  } catch { return invalid(); }
  const result=await registerClient(body,issuer);
  return res.status(result.error?400:201).json(result);
}

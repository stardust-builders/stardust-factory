import {dashboardOrigin} from '../../lib/auth.mjs';
import {oauthEnabled,publicOAuthHeaders,resource,scope} from '../../lib/mcp-oauth.mjs';

export default function handler(req,res){
  publicOAuthHeaders(res,'GET');
  if(req.method==='OPTIONS')return res.status(204).end();
  const issuer=dashboardOrigin(req);
  if(!issuer||!oauthEnabled())return res.status(404).end();
  if(req.method!=='GET')return res.status(405).end();
  if(req.query.document==='resource'){
    return res.json({resource:resource(issuer),authorization_servers:[issuer],scopes_supported:[scope]});
  }
  return res.json({
    issuer,
    authorization_endpoint:issuer+'/api/mcp-oauth/authorize',
    token_endpoint:issuer+'/api/mcp-oauth/token',
    registration_endpoint:issuer+'/api/mcp-oauth/register',
    authorization_response_iss_parameter_supported:true,
    client_id_metadata_document_supported:true,
    token_endpoint_auth_methods_supported:['none'],
    code_challenge_methods_supported:['S256'],
    response_types_supported:['code'],
    grant_types_supported:['authorization_code','refresh_token'],
    scopes_supported:[scope]
  });
}

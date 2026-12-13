import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import test from 'node:test';
import {SignJWT} from 'jose';
import authorize from '../api/mcp-oauth/authorize.js';
import metadata from '../api/mcp-oauth/metadata.js';
import register from '../api/mcp-oauth/register.js';
import token from '../api/mcp-oauth/token.js';
import login from '../api/auth/login.js';
import complete from '../api/auth/callback.js';
import {sign,verify} from './auth.mjs';
import {metadataDns,chatgptClient,resource,scope,validAccessToken} from './mcp-oauth.mjs';

const issuer='https://factory.example';
const redirect='https://chatgpt.com/connector_platform_oauth_redirect';
const publicHost=async()=>[{address:'93.184.216.34',family:4}];
metadataDns.resolve=publicHost;

function response(){
  return {
    headers:{},setHeader(key,value){this.headers[key]=value;},
    status(code){this.code=code;return this;},
    send(body){this.body=body;return this;},
    json(body){this.body=body;return this;},
    end(){return this;},
    redirect(code,location){this.code=code;this.location=location;return this;}
  };
}

function assertPage(result,status=200){
  assert.equal(result.code,status);
  assert.equal(result.headers['Content-Type'],'text/html; charset=utf-8');
  assert.equal(result.headers['Cache-Control'],'no-store');
  assert.equal(result.headers['Content-Security-Policy'],
    "default-src 'none'; style-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  assert.ok(result.body.includes('<link rel="stylesheet" href="/consent.css">'));
  assert.doesNotMatch(result.body,/<(?:style|script)\b|\sstyle\s*=/i);
}

function callbackFromPage(result,heading='Connected'){
  assertPage(result);
  assert.equal(result.headers['Referrer-Policy'],'no-referrer');
  assert.ok(result.body.includes(`<h1>${heading}</h1>`));
  const href=result.body.match(/<a class="button primary" href="([^"]+)">Continue<\/a>/)?.[1];
  assert.ok(href);
  assert.ok(result.body.includes(`<meta http-equiv="refresh" content="0;url=${href}">`));
  assert.doesNotMatch(href,/&(?!amp;|quot;|lt;|gt;|#39;)/);
  return new URL(href.replace(/&(amp|quot|lt|gt|#39);/g,(_,entity)=>({
    amp:'&',quot:'"',lt:'<',gt:'>','#39':"'"
  }[entity])));
}

function configure(){
  Object.assign(process.env,{
    FACTORY_ORIGINS:issuer,FACTORY_OWNER_EMAIL:'owner@example.test',
    FACTORY_SESSION_SECRET:randomBytes(32).toString('hex'),AUTH_GOOGLE_ID:'test',AUTH_GOOGLE_SECRET:'test',
    FACTORY_DATABASE_URL:'postgresql://test:test@ep-test.factory-test.example/factory'
  });
}

const headers={host:new URL(issuer).host};
const exchange=body=>token({method:'POST',headers:{...headers,'content-type':'application/x-www-form-urlencoded'},
  body:new URLSearchParams(body).toString()},response());
const registration=(body,type='application/json')=>register({method:'POST',headers:{...headers,'content-type':type},body},response());

test('sign-in notices use the consent shell',async()=>{
  configure();
  const unconfigured=await login({headers:{host:'other.example'},query:{}},response());
  assertPage(unconfigured,400);
  assert.ok(unconfigured.body.includes('<p>Open the factory dashboard on its configured domain.</p>'));
  const expired=await complete({headers,query:{}},response());
  assertPage(expired,400);
  assert.equal(expired.headers['Referrer-Policy'],'no-referrer');
  assert.ok(expired.body.includes('<p>Sign-in expired or canceled. Open the dashboard to try again.</p>'));
});

test('ChatGPT OAuth restricts consent to the owner and exchanges grants once',async t=>{
  configure();
  const owner=await sign({email:process.env.FACTORY_OWNER_EMAIL},'session','5m',issuer);
  const cookie='__Host-factory_session='+owner;
  const verifier=randomBytes(32).toString('base64url');
  const query={
    client_id:chatgptClient,redirect_uri:redirect,response_type:'code',state:'client-state',
    code_challenge_method:'S256',code_challenge:createHash('sha256').update(verifier).digest('base64url'),
    scope,resource:resource(issuer)
  };

  let grantTable=false;
  const consumed=new Set();
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url===chatgptClient){
      return Response.json({client_id:chatgptClient,redirect_uris:[redirect],token_endpoint_auth_methods_supported:['none'],
        grant_types:['authorization_code','refresh_token'],response_types:['code']});
    }
    assert.equal(url,'https://api.factory-test.example/sql');
    const body=JSON.parse(options.body);
    const fields=[{name:'id',dataTypeID:2950}];
    if(body.queries){
      assert.match(body.queries[0].query,/pg_advisory_xact_lock/);
      assert.match(body.queries[1].query,/CREATE TABLE IF NOT EXISTS/);
      grantTable=true;
      return Response.json({results:body.queries.map(()=>({fields:[],rows:[]}))});
    }
    assert.match(body.query,/ON CONFLICT \(id\) DO NOTHING/);
    if(!grantTable)return Response.json({code:'42P01',message:'missing table'},{status:400});
    const [id]=body.params;
    if(consumed.has(id))return Response.json({fields,rows:[]});
    consumed.add(id);
    return Response.json({fields,rows:[[id]]});
  });

  const resourceDocument=metadata({method:'GET',headers,query:{document:'resource'}},response()).body;
  assert.deepEqual(resourceDocument,{resource:resource(issuer),authorization_servers:[issuer],scopes_supported:[scope]});
  const serverDocument=metadata({method:'GET',headers,query:{}},response()).body;
  assert.equal(serverDocument.issuer,issuer);
  assert.equal(serverDocument.registration_endpoint,issuer+'/api/mcp-oauth/register');
  assert.equal(serverDocument.authorization_response_iss_parameter_supported,true);
  assert.deepEqual(serverDocument.code_challenge_methods_supported,['S256']);

  const rejected=await authorize({method:'GET',headers,query:{...query,redirect_uri:'https://example.org'}},response());
  assertPage(rejected,400);
  assert.ok(rejected.body.includes('<p>Invalid or expired authorization request.</p>'));
  const start=await authorize({method:'GET',headers,query},response());
  const intent=new URL(start.location,issuer).searchParams.get('mcp');
  assert.ok(intent);
  const loginResult=await login({method:'GET',headers,query:{mcp:intent}},response());
  assert.equal(new URL(loginResult.location).host,'accounts.google.com');
  const flowCookie=loginResult.headers['Set-Cookie'].split(';')[0];
  const flow=await verify({headers:{...headers,cookie:flowCookie}},'flow',issuer);
  assert.equal(flow.mcp,intent);

  const stale=await new SignJWT({email:process.env.FACTORY_OWNER_EMAIL})
    .setProtectedHeader({alg:'HS256'}).setIssuer(issuer).setAudience('session')
    .setIssuedAt(Math.floor(Date.now()/1000)-16*60).setExpirationTime('7d')
    .sign(new TextEncoder().encode(process.env.FACTORY_SESSION_SECRET));
  const staleHeaders={...headers,cookie:'__Host-factory_session='+stale};
  const staleGet=await authorize({method:'GET',headers:staleHeaders,query:{intent}},response());
  assert.equal(staleGet.code,302);
  assert.equal(staleGet.location,'/api/auth/login?mcp='+encodeURIComponent(intent));
  const stalePost=await authorize({method:'POST',headers:{...staleHeaders,origin:issuer},
    body:{intent,choice:'allow'}},response());
  assertPage(stalePost,401);
  assert.ok(stalePost.body.includes('<p>Sign in to Factory and try connecting again.</p>'));

  const consent=await authorize({method:'GET',headers:{...headers,cookie},query:{intent}},response());
  assertPage(consent);
  assert.match(consent.body,/<h1>ChatGPT \(chatgpt\.com\)<\/h1>/);
  assert.ok(consent.body.includes('Signed in as the Factory owner'));
  const posted={method:'POST',headers:{...headers,origin:issuer,cookie},body:{intent,choice:'allow'}};
  assert.equal((await authorize({...posted,headers:{...headers,origin:issuer}},response())).code,401);
  assert.equal((await authorize({...posted,headers:{...headers,cookie}},response())).code,403);
  // Browsers send "Origin: null" for a same-origin form POST under a no-referrer policy.
  const nullOrigin=extra=>({...posted,headers:{...headers,origin:'null',cookie,...extra}});
  assert.equal((await authorize(nullOrigin({}),response())).code,403);
  assert.equal((await authorize(nullOrigin({'sec-fetch-site':'cross-site'}),response())).code,403);
  callbackFromPage(await authorize(nullOrigin({'sec-fetch-site':'same-origin'}),response()));
  assert.equal(consent.headers['Referrer-Policy'],'same-origin');
  const denied=await authorize({...posted,body:{intent,choice:'deny'}},response());
  const deniedCallback=callbackFromPage(denied,'Request denied');
  assert.equal(deniedCallback.searchParams.get('error'),'access_denied');
  assert.equal(deniedCallback.searchParams.get('iss'),issuer);
  assert.equal(deniedCallback.searchParams.get('state'),query.state);
  assert.equal(deniedCallback.searchParams.has('code'),false);
  const accepted=await authorize(posted,response());
  const callback=callbackFromPage(accepted);
  assert.equal(callback.origin+callback.pathname,redirect);
  assert.equal(callback.searchParams.get('iss'),issuer);
  assert.equal(callback.searchParams.get('state'),query.state);
  const code=callback.searchParams.get('code');
  assert.ok(code);
  const form={grant_type:'authorization_code',client_id:chatgptClient,redirect_uri:redirect,code,code_verifier:verifier,resource:resource(issuer)};
  assert.equal((await exchange({...form,code_verifier:randomBytes(32).toString('base64url')})).body.error,'invalid_grant');
  assert.equal((await exchange({...form,resource:'https://wrong.example'})).body.error,'invalid_target');
  const result=await exchange(form);
  assert.equal(result.code,200);
  assert.equal(await validAccessToken(result.body.access_token,issuer),true);
  assert.equal(await validAccessToken(result.body.access_token,'https://other.example'),false);
  assert.equal(await validAccessToken(result.body.refresh_token,issuer),false);
  assert.equal((await exchange(form)).body.error,'invalid_grant');

  const refresh={grant_type:'refresh_token',client_id:chatgptClient,refresh_token:result.body.refresh_token};
  const responses=await Promise.all([exchange(refresh),exchange(refresh)]);
  assert.deepEqual(responses.map(entry=>entry.code).sort(),[200,400]);
});

test('registered clients can authorize HTTPS and loopback redirects with owner consent',async t=>{
  configure();
  const consumed=new Set();
  t.mock.method(globalThis,'fetch',async(url,{body})=>{
    assert.equal(url,'https://api.factory-test.example/sql');
    const [id]=JSON.parse(body).params;
    const rows=consumed.has(id)?[]:[[id]];
    consumed.add(id);
    return Response.json({fields:[{name:'id',dataTypeID:2950}],rows});
  });

  const client_name='<script>alert("x")</script> & client';
  const redirect_uris=['https://example.com/cb?first=a%26b&second=c','http://127.0.0.1/cb'];
  const registered=await registration({client_name:' \u0000'+client_name+' ',redirect_uris});
  assert.equal(registered.code,201);
  const {client_id}=registered.body;
  assert.deepEqual(registered.body,{client_id,client_name,redirect_uris,
    grant_types:['authorization_code','refresh_token'],response_types:['code'],
    token_endpoint_auth_method:'none',client_id_issued_at:registered.body.client_id_issued_at});
  assert.ok(Number.isInteger(registered.body.client_id_issued_at));
  assert.equal(registered.headers['Cache-Control'],'no-store');

  const cookieFor=async email=>'__Host-factory_session='+await sign({email},'session','5m',issuer);
  const owner=await cookieFor('owner@example.test');
  const stranger=await cookieFor('stranger@example.test');
  const verifier=randomBytes(32).toString('base64url');
  const query={client_id,redirect_uri:redirect_uris[0],response_type:'code',code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const start=(query,cookie)=>authorize({method:'GET',headers:{...headers,cookie},query},response());
  for(const changes of [{redirect_uri:'https://example.com/other'},{redirect_uri:'http://127.0.0.1:65534/other'},
    {code_challenge:undefined},{code_challenge_method:'plain'},{state:'a'.repeat(513)},
    {scope:'other'},{resource:issuer}]){
    assert.equal((await start({...query,...changes})).code,400);
  }

  const loginRedirect=await start(query);
  assert.equal(loginRedirect.code,302);
  const intent=new URL(loginRedirect.location,issuer).searchParams.get('mcp');
  assert.ok(intent);
  const posted={method:'POST',headers:{...headers,origin:issuer,cookie:stranger},body:{intent,choice:'allow'}};
  assert.equal((await authorize(posted,response())).code,401);

  const impersonatorRedirect='https://evil.example/cb';
  const impersonator=await registration({client_name:'ChatGPT',redirect_uris:[impersonatorRedirect]});
  assert.equal(impersonator.code,201);
  const impersonatorConsent=await start({...query,client_id:impersonator.body.client_id,redirect_uri:impersonatorRedirect},owner);
  assert.match(impersonatorConsent.body,/<h1>evil\.example<\/h1>/);
  assert.match(impersonatorConsent.body,/The app calls itself &quot;ChatGPT&quot; \(not verified\)\./);
  assert.match(impersonatorConsent.body,/Only allow this if you just started connecting an app to Factory yourself\./);
  assert.doesNotMatch(impersonatorConsent.body,/Connect ChatGPT/);

  for(const redirect_uri of [redirect_uris[0],'http://127.0.0.1:54321/cb']){
    const consent=await start({...query,redirect_uri},owner);
    assert.match(consent.body,/The app calls itself &quot;&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; client&quot; \(not verified\)\./);
    assert.doesNotMatch(consent.body,/<script>/);
    assert.ok(consent.body.includes('You will be sent back to <b>'+new URL(redirect_uri).host+'</b>'));
    const intent=consent.body.match(/name="intent" value="([^"]+)"/)[1];
    const allowed=await authorize({...posted,headers:{...posted.headers,cookie:owner},body:{intent,choice:'allow'}},response());
    const callback=callbackFromPage(allowed);
    const original=new URL(redirect_uri);
    assert.equal(callback.origin+callback.pathname,original.origin+original.pathname);
    for(const [name,value] of original.searchParams)assert.equal(callback.searchParams.get(name),value);
    if(original.search)assert.ok(allowed.body.includes('?first=a%26b&amp;second=c&amp;iss='));
    assert.equal(callback.searchParams.get('iss'),issuer);
    assert.equal(callback.searchParams.has('state'),false);
    const form={grant_type:'authorization_code',client_id,redirect_uri,code:callback.searchParams.get('code'),
      code_verifier:verifier};
    assert.equal((await exchange({...form,client_id:chatgptClient})).body.error,'invalid_grant');
    assert.equal((await exchange({...form,redirect_uri:redirect})).body.error,'invalid_grant');
    const result=await exchange(form);
    assert.equal(result.code,200);
    assert.equal(await validAccessToken(result.body.access_token,issuer),true);
    const refresh={grant_type:'refresh_token',refresh_token:result.body.refresh_token};
    assert.equal((await exchange({...refresh,client_id:chatgptClient})).body.error,'invalid_grant');
    assert.equal((await exchange({...refresh,client_id})).code,200);
  }

  const longRedirect='https://example.com/'+'a'.repeat(2028);
  const longRegistration=await registration({redirect_uris:[longRedirect]});
  assert.equal(longRegistration.code,201);
  const longStart=await start({...query,client_id:longRegistration.body.client_id,redirect_uri:longRedirect});
  const longIntent=new URL(longStart.location,issuer).searchParams.get('mcp');
  const loginResult=await login({method:'GET',headers,query:{mcp:longIntent}},response());
  const cookies=loginResult.headers['Set-Cookie'];
  assert.ok(Array.isArray(cookies));
  assert.ok(cookies.every(entry=>entry.length<4096));
  const flow=await verify({headers:{...headers,cookie:cookies.map(entry=>entry.split(';')[0]).join('; ')}},'flow',issuer);
  assert.equal(flow.mcp,longIntent);
});

test('registration validates redirect URIs, metadata, media type and size',async()=>{
  configure();
  for(const redirect_uris of [[],Array(6).fill('https://example.com/cb'),...[
    'javascript:alert(1)','http://evil.com/cb','native.app:/cb','https://example.com/cb#',
    'https://user@example.com/cb','http://127.1/cb','https://example.com/'+'a'.repeat(2048)
  ].map(uri=>[uri])]){
    const result=await registration({redirect_uris});
    assert.equal(result.code,400);
    assert.equal(result.body.error,'invalid_redirect_uri');
  }
  const valid={redirect_uris:['http://localhost:9000/path','http://[::1]/cb']};
  for(const update of [{token_endpoint_auth_method:'client_secret_basic'},{client_name:123},
    {grant_types:['client_credentials']},{response_types:['token']},{extra:'a'.repeat(16384)},
    {redirect_uris:Array.from({length:5},(_,i)=>'https://example.com/'+i+'a'.repeat(1000))}]){
    const result=await registration({...valid,...update});
    assert.equal(result.code,400);
    assert.equal(result.body.error,'invalid_client_metadata');
  }
  assert.equal((await registration(valid,'text/plain')).body.error,'invalid_client_metadata');
  assert.equal((await registration('{')).body.error,'invalid_client_metadata');
  const raw=await registration(JSON.stringify({...valid,client_name:'a'.repeat(150)}),'application/json; charset=utf-8');
  assert.equal(raw.code,201);
  assert.equal(raw.body.client_name.length,100);
});

test('CIMD requires an exact metadata ID and a bounded document at a public HTTPS URL',async t=>{
  configure();
  const client_id='https://client.example/oauth.json';
  const redirect_uri='https://example.com/cb';
  let documentId=client_id;
  let extra='';
  let metadataRequests=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    if(url==='https://api.factory-test.example/sql'){
      return Response.json({fields:[{name:'id',dataTypeID:2950}],rows:[[JSON.parse(options.body).params[0]]]});
    }
    metadataRequests+=1;
    assert.equal(url,client_id);
    assert.equal(options.redirect,'error');
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({client_id:documentId,redirect_uris:[redirect_uri],extra});
  });
  const cookie='__Host-factory_session='+await sign({email:'owner@example.test'},'session','5m',issuer);
  const verifier=randomBytes(32).toString('base64url');
  const query={client_id,redirect_uri,response_type:'code',code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url')};
  const start=client_id=>authorize({method:'GET',headers:{...headers,cookie},query:{...query,client_id}},response());
  const consent=await start(client_id);
  assert.match(consent.body,/<h1>client\.example<\/h1>/);
  assert.match(consent.body,/You will be sent back to <b>example\.com<\/b>/);
  const intent=consent.body.match(/name="intent" value="([^"]+)"/)[1];
  const allowed=await authorize({method:'POST',headers:{...headers,origin:issuer,cookie},
    body:{intent,choice:'allow'}},response());
  const code=callbackFromPage(allowed).searchParams.get('code');
  const result=await exchange({grant_type:'authorization_code',client_id,redirect_uri,code,code_verifier:verifier});
  assert.equal(result.code,200);
  assert.equal(await validAccessToken(result.body.access_token,issuer),true);
  documentId='https://other.example/oauth.json';
  assert.equal((await start(client_id)).code,400);
  documentId=client_id;
  extra='a'.repeat(10240);
  assert.equal((await start(client_id)).code,400);
  for(const invalid of ['https://127.0.0.1/oauth.json','https://[::1]/oauth.json','https://localhost/oauth.json',
    'https://client.example:8443/oauth.json','https://client.example','https://client.example/']){
    assert.equal((await start(invalid)).code,400);
  }
  for(const address of [{address:'10.0.0.1',family:4},{address:'169.254.169.254',family:4},{address:'fd00::1',family:6},{address:'::ffff:7f00:1',family:6}]){
    metadataDns.resolve=async()=>[{address:'93.184.216.34',family:4},address];
    assert.equal((await start(client_id)).code,400);
  }
  metadataDns.resolve=publicHost;
  assert.equal(metadataRequests,3);
});

test('public OAuth endpoints allow browser preflight and return CORS headers',async()=>{
  configure();
  for(const [endpoint,method] of [[register,'POST'],[token,'POST'],[metadata,'GET']]){
    const preflight=await endpoint({method:'OPTIONS',headers},response());
    assert.equal(preflight.code,204);
    assert.equal(preflight.headers['Access-Control-Allow-Methods'],method+', OPTIONS');
    assert.equal(preflight.headers['Access-Control-Allow-Headers'],'Content-Type');
    assert.equal(preflight.headers['Access-Control-Allow-Origin'],'*');
    const actual=await endpoint({method,headers,query:{}},response());
    assert.equal(actual.headers['Access-Control-Allow-Origin'],'*');
    assert.equal(actual.headers['Access-Control-Allow-Credentials'],undefined);
  }
});

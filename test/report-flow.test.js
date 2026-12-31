'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rize-report-test-'));
process.env.DATA_DIR = dir;
process.env.ANTHROPIC_API_KEY = 'test-only';
process.env.SLACK_BOT_TOKEN = 'test-only';
process.env.SLACK_CHANNEL_ID = 'C_TEST';

let aiCalls = [], mediaCalls = [], slackCalls = [], mode = 'normal', failSlack = false, failMedia = false;
// Stub both external providers before loading application modules. No external requests.
require.cache[require.resolve('@anthropic-ai/sdk')] = { exports: class {
  constructor(){ this.messages = { create: async payload => {
    aiCalls.push(payload);
    if(mode === 'failure') throw new Error('offline');
    if(mode === 'malformed') return {content:[{type:'text',text:'invalid JSON'}]};
    if(mode === 'structured') return {content:[{type:'text',text:JSON.stringify({summary:'Lỗi upload',steps:'Ảnh lỗi',stepItems:[{source:'bấm upload',action:'Bấm tải ảnh lên'},{source:'Chụp ảnh',action:'Chụp ảnh'},{source:'Đăng nhập',action:'Đăng nhập app'}]})}]};
    if(mode === 'legacy') return {content:[{type:'text',text:'Đủ thông tin.\n[REPORT_READY]'+JSON.stringify({details:'Legacy bug',account:'PG TEST',platform:'Zoho',summary:'Legacy',category:'App Bug',steps:'Open'})}]};
    return {content:[{type:'text',text: JSON.stringify(payload.system
      ? {summary:'Lỗi tải ảnh',details:'Ảnh tải thất bại (500).',account:'FAMMERLOC_DAO HUU CANH_CHAU PHU - 03\nFAMMERLOC _DAO HUU CANH_CHAU PHU-03',platform:'',appVersion:'',steps:'Ảnh tải thất bại (500).',category:'AWD Task',urgency:'',email:'not-a-reporter@example.test',conflicts:['Tên PG cần xác minh']}
      : {heading:'Photo upload failed',description:'Photo upload failed (500).',account:'PG TEST-01',steps:''})}]};
  }};}
}};
const response = data => ({ ok:true, status:200, json:async()=>data });
require.cache[require.resolve('node-fetch')] = {exports: async (url,opts)=>{
  if(url.includes('chat.postMessage')) {
    slackCalls.push(JSON.parse(opts.body));
    return response(failSlack?{ok:false,error:'invalid_auth'}:{ok:true,ts:'100.1',channel:'C_TEST'});
  }
  if(url.includes('files.getUploadURLExternal'))return response({ok:true,upload_url:'https://example.test/upload',file_id:'F1'});
  if(url.includes('example.test/upload')){mediaCalls.push(opts.body);return {ok:!failMedia,status:failMedia?500:200};}
  if(url.includes('files.completeUploadExternal'))return response({ok:true});
  return response({ok:true});
}};
const app = require('../index');
const store = require('../store');
const server = app.listen(0,'127.0.0.1');
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG/8AAAAASUVORK5CYII=';
const video = 'data:video/mp4;base64,AAECAw==';
async function call(route,body){
  if(!server.listening)await new Promise(r=>server.once('listening',r));
  const r=await fetch('http://127.0.0.1:'+server.address().port+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  return {status:r.status,body:await r.json()};
}
after(()=>{server.close();fs.rmSync(dir,{recursive:true,force:true})});
test('image-first preview passes actual multimodal blocks, not attachment counts',async()=>{
  const r=await call('/reports/preview',{sourceText:'',images:[image,image],attachmentCount:2});
  assert.equal(r.status,200);assert.equal(r.body.aiStatus,'analyzed');assert.equal(r.body.analyzedImages,2);
  assert.equal(r.body.fields.account,'FAMMERLOC_DAO HUU CANH_CHAU PHU - 03');assert.equal(r.body.fields.fgName,'FAMMERLOC_DAO HUU CANH_CHAU PHU');assert.equal(r.body.fields.pgIndex,'03');assert.equal(r.body.fields.email,'');assert.equal(r.body.fields.details,'');assert.equal(r.body.fields.steps,'');
  const blocks=aiCalls.at(-1).messages[0].content;
  assert.equal(blocks.filter(x=>x.type==='image').length,2);
  assert.equal(blocks[1].source.data,image.split(',')[1]);assert.equal(r.body.conflicts.length,1);
});
test('text-only preview does not block missing optional fields',async()=>{
  const r=await call('/reports/preview',{sourceText:'Upload bị lỗi',images:[],attachmentCount:0});
  assert.equal(r.status,200);assert.equal(r.body.fields.platform,'');assert.equal(r.body.fields.details,'Upload bị lỗi');assert.equal(r.body.fields.steps,'');
});
test('AI fails or returns malformed JSON; raw evidence remains usable',async()=>{
  for(const m of ['failure','malformed']){
    mode=m; const r=await call('/reports/preview',{sourceText:'Mô tả gốc',images:[image],attachmentCount:1});
    assert.equal(r.status,200);assert.equal(r.body.fields.details,'Mô tả gốc');assert.equal(r.body.aiStatus,'unavailable');
  }
  mode='normal';
});
test('video-only report has raw fallback without calling vision',async()=>{
  const count=aiCalls.length;
  const r=await call('/reports/preview',{sourceText:'',images:[],attachmentCount:1});
  assert.equal(r.status,200);assert.equal(r.body.aiStatus,'unavailable');assert.equal(aiCalls.length,count);
});
test('empty evidence and unsupported media are rejected',async()=>{
  assert.equal((await call('/reports/preview',{sourceText:'',images:[],attachmentCount:0})).status,400);
  assert.equal((await call('/reports/preview',{sourceText:'',images:[video],attachmentCount:1})).status,400);
  assert.equal((await call('/reports/preview',{sourceText:'x',images:Array(9).fill(image),attachmentCount:9})).status,400);
});
test('explicit submit preserves corrected fields, originals, raw text, and returns same ID on retry',async()=>{
  const count=slackCalls.length;
  const body={requestId:randomUUID(),sourceText:'Original text',fields:{details:'Corrected issue',summary:'Corrected title',account:'PG CORRECTED',platform:'',email:''},images:[image,video],aiStatus:'unavailable'};
  const r=await call('/reports/submit',body);assert.equal(r.status,200);assert.equal(r.body.delivery,'sent');assert.equal(r.body.imageCount,2);
  assert.match(r.body.reportId,/^\d{8}-RPT-\d{3}$/);
  const saved=store.getReport(r.body.reportId);assert.equal(saved.account,'PG CORRECTED');assert.equal(saved.rawDescription,'Original text');assert.equal(saved.details,'Corrected issue');
  assert.deepEqual(store.getReportImages(r.body.reportId),body.images);
  assert.deepEqual(mediaCalls.at(-2),Buffer.from(image.split(',')[1],'base64'));
  const again=await call('/reports/submit',body);assert.equal(again.body.reportId,r.body.reportId);assert.equal(slackCalls.length,count+1);
});
test('invalid email rejects only invalid supplied email, empty remains allowed',async()=>{
  const r=await call('/reports/submit',{requestId:randomUUID(),sourceText:'x',fields:{email:'oops'},images:[]});
  assert.equal(r.status,400);
});
test('Slack failure preserves stored data and reports failed, not sent',async()=>{
  failSlack=true;
  const r=await call('/reports/submit',{requestId:randomUUID(),sourceText:'failed upload',fields:{},images:[image],aiStatus:'unavailable'});
  failSlack=false;
  assert.equal(r.status,200);assert.equal(r.body.delivery,'failed');assert.deepEqual(store.getReportImages(r.body.reportId),[image]);
  assert.equal(store.getReport(r.body.reportId).status,'Slack Failed');
});
test('media upload failure is reported as partial, retaining originals',async()=>{
  failMedia=true;
  const r=await call('/reports/submit',{requestId:randomUUID(),sourceText:'failed upload',fields:{},images:[image],aiStatus:'unavailable'});
  failMedia=false;
  assert.equal(r.body.delivery,'partial');assert.equal(r.body.uploadedCount,0);
  assert.deepEqual(store.getReportImages(r.body.reportId),[image]);
});
test('legacy confirm preserves draft on correction, not reset or accidental submit',async()=>{
  const sessionId='legacy-test';
  mode='legacy';
  await call('/message',{sessionId,text:'Legacy bug',images:[image]});
  mode='normal';
  const confirm=await call('/message',{sessionId,text:'user@rize.farm',images:[]});
  assert.equal(confirm.body.isConfirm,true);
  const count=slackCalls.length;
  const correction=await call('/message',{sessionId,text:'Chưa gửi nha, PG bị sai',images:[]});
  assert.equal(correction.body.isConfirm,true);
  assert.match(correction.body.messages.join(' '),/Legacy bug/);
  assert.equal(slackCalls.length,count);
  const explicit=await call('/message',{sessionId,text:'✅ Gửi báo cáo',images:[]});
  assert.equal(explicit.body.done,true);assert.equal(slackCalls.length,count+1);
});

test('PG inference preserves terminal index and corrected name; ambiguous accounts remain unclassified',async()=>{
  for(const [account,pg,fg,index] of [
    ['FAMMERLOC_DAO HUU CANH_CHAU PHU - 03','FAMMERLOC_DAO HUU CANH_CHAU PHU - 03','FAMMERLOC_DAO HUU CANH_CHAU PHU','03'],
    ['FG-WEST-007','FG-WEST-007','FG-WEST','007'],
    ['FG_ONLY_WITH_UNDERSCORE','','',''],
    ['Land ID - 03','','',''],
    ['FG A - 03; FG B - 04','','','']
  ]){
    const r=await call('/reports/submit',{requestId:randomUUID(),sourceText:'x',fields:{account},images:[],aiStatus:'unavailable'});
    assert.equal(r.status,200);const saved=store.getReport(r.body.reportId);
    assert.equal(saved.account,account);assert.equal(saved.pgName,pg);assert.equal(saved.fgName,fg);assert.equal(saved.pgIndex,index);
  }
});

test('urgency defaults to Medium and retains explicit High or Low in Slack',async()=>{
  const preview=await call('/reports/preview',{sourceText:'Bug',images:[],attachmentCount:0});
  assert.equal(preview.body.fields.urgency,'Medium');
  for(const [value,expected] of [[undefined,'Medium'],['','Medium'],['unknown','Medium'],['High','High'],['Low','Low']]){
    const r=await call('/reports/submit',{requestId:randomUUID(),sourceText:'Bug',fields:{urgency:value},images:[],aiStatus:'unavailable'});
    assert.equal(r.status,200);assert.equal(store.getReport(r.body.reportId).urgency,expected);
    assert.match(slackCalls.at(-1).text,new RegExp('Urgency:.*'+expected));
  }
});
test('optional user-reported device fields persist and appear in Slack without changing delivery',async()=>{
  const r=await call('/reports/submit',{requestId:randomUUID(),sourceText:'Bug',fields:{platform:'Android',osVersion:'Android 15',deviceModel:'Samsung A55'},images:[],aiStatus:'unavailable'});
  assert.equal(r.body.delivery,'sent');const saved=store.getReport(r.body.reportId);
  assert.equal(saved.osVersion,'Android 15');assert.equal(saved.deviceModel,'Samsung A55');
  assert.match(slackCalls.at(-1).text,/OS \(reported\):.*Android 15/);assert.match(slackCalls.at(-1).text,/Device \(reported\):.*Samsung A55/);
});

test('Zalo structured steps are numbered, grounded in reporter text, and never sourced from screenshots alone',async()=>{
  mode='structured';
  try{
    const r=await call('/reports/preview',{sourceText:'Chụp ảnh xong bấm upload thì báo lỗi',images:[image],attachmentCount:1,stepStyle:'structured'});
    assert.equal(r.status,200);assert.equal(r.body.fields.steps,'1. Chụp ảnh\n2. Bấm tải ảnh lên');
    assert.match(aiCalls.at(-1).system,/stepItems/);
    const img=await call('/reports/preview',{sourceText:'',images:[image],attachmentCount:1,stepStyle:'structured'});
    assert.equal(img.body.fields.steps,'');
  }finally{mode='normal';}
});

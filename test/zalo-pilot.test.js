'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createZaloPilot,approvedMediaURL,imageType}=require('../zalo');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aElsAAAAASUVORK5CYII=','base64');
const data='data:image/png;base64,'+png.toString('base64');
const code='pilot-secret',secret='webhook-secret',reportId='20261231-RPT-123';
function setup(t,overrides={}){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'zalo-test-'));
  t.after(async()=>{adapter.close();await new Promise(setImmediate);fs.rmSync(dir,{recursive:true,force:true})});
  const out=[],previews=[],submits=[],statuses=[];
  let n=0,clock=Date.now();
  const options={autoTimers:false,debounceMs:9000,now:()=>clock,dir,token:'fake',secret,pilotCode:code,logger:{warn(){}},
    api:async(method,body)=>out.push({method,...body}),
    getPhoto:async()=>({data,size:png.length}),
    preview:async b=>{previews.push(b);return {fields:{summary:'Lỗi ảnh',steps:'Mở app',details:b.sourceText,account:'FG - 03',urgency:'Medium'},aiStatus:'analyzed'}},
    submit:async b=>{submits.push(b);return {saved:true,reportId,delivery:'sent'}},
    getStatus:async id=>{statuses.push(id);return 'Fixed'},...overrides};
  let adapter=createZaloPilot(options);
  function event(user,text,opt={}){
    return {event_name:opt.photo?'message.image.received':'message.text.received',message:{message_id:opt.id||String(++n),date:Date.now(),from:{id:user,is_bot:false,display_name:opt.name,displayName:opt.altName,name:opt.rawName},chat:{id:'chat-'+user,chat_type:opt.group?'GROUP':'PRIVATE'},...(opt.photo?{photo_url:opt.photo,caption:text}:{text})}};
  }
  async function send(user,text,opt={}){
    const body=event(user,text,opt);const status=adapter.accept(body,opt.header||secret);await adapter.drain();return status;
  }
  return {send,event,out,previews,submits,statuses,restart:()=>{adapter.close();adapter=createZaloPilot(options)},advance:async(ms=9000)=>{clock+=ms;await adapter.drain()},last:()=>out.at(-1)?.text};
}
test('Zalo webhook authenticates, ignores groups and optional closed mode retains pilot entry',async t=>{
  const a=setup(t,{maxUsers:1,requirePilotCode:true});
  assert.equal(await a.send('u','wrong',{header:'invalid'}),403);
  assert.equal(await a.send('u',code,{group:true}),200);
  await a.send('u','hello');assert.equal(a.out.length,0);
  await a.send('u',code);assert.equal(a.out.length,1);
  await a.send('v',code);assert.equal(a.out.length,2);assert.match(a.last(),/đủ số người dùng/);
  await a.send('v','test');assert.equal(a.out.length,2);
});
test('Zalo text and images join one draft, require review, and submit once; status is owner-only',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');await a.send('v',code);
  await a.send('u','Tải ảnh thất bại');
  const count=a.out.length;
  await a.send('u','',{photo:'https://example.test/photo'});assert.equal(a.out.length,count);
  await a.send('u','GỬI');assert.equal(a.submits.length,0);
  await a.send('v','Lỗi khác');await a.send('u','XEM');
  assert.equal(a.previews.length,1);assert.equal(a.previews[0].sourceText,'Tải ảnh thất bại');assert.deepEqual(a.previews[0].images,[data]);
  await a.send('u','GỬI',{id:'last'});assert.equal(a.submits.length,1);
  assert.equal(a.submits[0].fields.urgency,'Medium');assert.deepEqual(a.submits[0].images,[data]);
  await a.send('u','GỬI',{id:'last'});await a.send('u','GỬI');assert.equal(a.submits.length,1);
  await a.send('v',reportId);assert.equal(a.statuses.length,0);
  await a.send('u',reportId);assert.deepEqual(a.statuses,[reportId]);assert.match(a.last(),/Đã xử lý/);
  await a.send('v','XEM');assert.equal(a.previews[1].sourceText,'Lỗi khác');
});
test('Zalo persists review corrections, preferences and explicit cancellation across restart',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Lỗi');await a.send('u','XEM');
  await a.send('u','PG: FG - 05\nEmail: ag@example.com\nĐiện thoại: iOS\nPhiên bản app: 3.12.0\nUrgency: High');
  a.restart();await a.send('u','GỬI');
  assert.equal(a.submits[0].fields.account,'FG - 05');
  assert.equal(a.submits[0].fields.urgency,'High');
  await a.send('u','Lỗi mới');await a.send('u','XEM');
  assert.match(a.last(),/ag@example.com/);assert.match(a.last(),/iOS/);
  await a.send('u','HỦY');await a.send('u','XEM');await a.send('u','XÓA');
  // XEM canceled the pending delete; draft remains and requires fresh review for new evidence.
  await a.send('u','XEM');assert.match(a.last(),/Vấn đề/);
  await a.send('u','HỦY');await a.send('u','XÓA');
  await a.send('u','XEM');assert.match(a.last(),/trước/);
});
test('Zalo keeps originals when large images cannot be analyzed and failed image download retains draft',async t=>{
  const a=setup(t,{getPhoto:async url=>{if(url==='bad')throw Error('bad');return {data,size:1100000}}});
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');await a.send('u','Lỗi upload');await a.send('u','',{photo:'bad'});
  assert.match(a.last(),/Chưa tải/);
  await a.send('u','',{photo:'large'});await a.send('u','XEM');
  assert.equal(a.previews[0].attachmentCount,1);assert.deepEqual(a.previews[0].images,[]);
  await a.send('u','GỬI');assert.deepEqual(a.submits[0].images,[data]);assert.equal(a.submits[0].sourceText,'Lỗi upload');
});
test('Zalo media restriction rejects unknown hosts, cleartext and invalid image headers',()=>{
  const hosts=['zadn.vn'];
  assert.equal(approvedMediaURL('https://photo.zadn.vn/path',hosts).hostname,'photo.zadn.vn');
  for(const url of ['http://photo.zadn.vn/path','https://zadn.vn.evil.test/a','https://127.0.0.1/a','https://user@zadn.vn/a'])assert.throws(()=>approvedMediaURL(url,hosts));
  assert.equal(imageType(png),'image/png');assert.equal(imageType(Buffer.from('not an image')),'');
});
test('image first, separate text plus trailing XEM merges evidence and previews once, Medium overrides AI',async t=>{
  const seen=[];
  const a=setup(t,{preview:async b=>{seen.push(b);return {fields:{summary:'Lỗi ảnh',steps:'',urgency:'High',account:'FG - 03'},aiStatus:'analyzed'}}});
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');
  await a.send('u','',{photo:'https://example.test/img'});
  assert.equal(a.previews.length,0);
  await a.send('u','Em tải ảnh không được, vào lại app mất hình. XEM');
  assert.equal(seen.length,1);assert.deepEqual(seen[0].images,[data]);
  assert.equal(seen[0].sourceText,'Em tải ảnh không được, vào lại app mất hình.');
  assert.match(a.last(),/Urgency: Medium/);
  assert.match(a.last(),/Các bước thực hiện: Chưa rõ/);
  assert.equal(a.submits.length,0);
  await a.send('u','GỬI');assert.equal(a.submits.length,1);
  assert.equal(a.submits[0].fields.urgency,'Medium');
});
test('text that uses ordinary xem is not a command, subsequent evidence requires review again',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','chị xem');
  assert.equal(a.previews.length,0);
  await a.send('u','xem báo cáo');assert.equal(a.previews.length,1);
  await a.send('u','Thêm lỗi khác');await a.send('u','GỬI');
  assert.equal(a.submits.length,0);await a.send('u','XEM');
  assert.equal(a.previews[1].sourceText,'chị xem\nThêm lỗi khác');
});
test('Zalo profile saved by user ID immediately and reused after restart and cancellation without cross-user leakage',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('v',code);
  await a.send('u','Email: ag@example.com\nĐiện thoại: Android\nOS: Android 15\nModel: Samsung A55\nPhiên bản app: 3.12.0');
  assert.match(a.last(),/đã lưu/i);
  await a.send('u','XEM');assert.match(a.last(),/trước/);
  a.restart();await a.send('u','HỒ SƠ');assert.match(a.last(),/Samsung A55/);
  await a.send('u','Lỗi');await a.send('u','XEM');assert.match(a.last(),/Android 15/);assert.match(a.last(),/ag@example.com/);
  await a.send('u','HỦY');await a.send('u','XÓA');
  await a.send('u','Lỗi mới');await a.send('u','XEM');await a.send('u','GỬI');
  assert.equal(a.submits[0].fields.osVersion,'Android 15');assert.equal(a.submits[0].fields.deviceModel,'Samsung A55');
  assert.equal(a.submits[0].fields.email,'ag@example.com');assert.equal(a.submits[0].fields.appVersion,'3.12.0');
  await a.send('v','Lỗi');await a.send('v','XEM');assert.doesNotMatch(a.last(),/ag@example.com|Samsung A55/);
  await a.send('u','iOS');await a.send('u','HỒ SƠ');assert.doesNotMatch(a.last(),/Android 15|Samsung A55/);
});
test('AI-inferred platform is not saved into the user profile',async t=>{
  const a=setup(t,{preview:async()=>({fields:{summary:'Lỗi',platform:'Android'},aiStatus:'analyzed'})});
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');await a.send('u','Lỗi');await a.send('u','XEM');await a.send('u','GỬI');
  await a.send('u','HỒ SƠ');assert.match(a.last(),/Điện thoại: Chưa rõ/);
});
test('Zalo personalized greeting uses saved display name and never pollutes an existing draft',async t=>{
  const a=setup(t);
  await a.send('u',code,{name:'Quốc'});
  assert.match(a.last(),/Chào Quốc! Mình là Bot Rize/);
  a.restart();await a.send('u','Hi');
  assert.match(a.last(),/Chào Quốc!/);assert.equal(a.previews.length,0);
  await a.send('u','XEM');assert.match(a.last(),/trước/);
  await a.send('u','Lỗi ảnh');await a.send('u','Hello!',{name:'Minh Quốc'});
  assert.match(a.last(),/Chào Minh Quốc!/);assert.match(a.last(),/vẫn đang giữ/);
  await a.send('u','XEM');assert.equal(a.previews[0].sourceText,'Lỗi ảnh');
  await a.send('v',code);assert.match(a.last(),/Chào bạn!/);
});
test('automatic quiet-window preview merges images and separate text; natural metadata updates only fields',async t=>{
  const a=setup(t);
  await a.send('u',code,{name:'Quốc'});
  const n=a.out.length;
  await a.send('u','',{photo:'https://example.test/one'});
  await a.advance(4000);
  await a.send('u','Em tải ảnh mặt ruộng không được, vô lại app bị mất hình luôn');
  await a.send('u','',{photo:'https://example.test/two'});
  await a.advance(8000);assert.equal(a.previews.length,0);assert.equal(a.out.length,n+1);
  await a.advance(1000);assert.equal(a.previews.length,1);assert.equal(a.previews[0].attachmentCount,2);
  assert.match(a.last(),/bắt buộc trước khi gửi/);
  await a.send('u','điện thoại iOS, email samantha@example.test, version mới nhất á');
  assert.match(a.last(),/iOS/);assert.match(a.last(),/samantha@example.test/);assert.doesNotMatch(a.last(),/Vấn đề:/);
  assert.equal(a.previews.length,1);
  await a.send('u','ok gửi đi');assert.equal(a.submits.length,0);
  await a.send('u','3.12.0');await a.send('u','ok gửi đi');assert.equal(a.submits.length,1);
  assert.equal(a.submits[0].fields.email,'samantha@example.test');assert.equal(a.submits[0].fields.platform,'iOS');
  assert.equal(a.submits[0].fields.appVersion,'3.12.0');assert.doesNotMatch(a.submits[0].sourceText,/email|iOS/);
  await a.send('u','Lỗi mới');await a.advance();assert.match(a.last(),/samantha@example.test/);
});
test('generic OK cannot submit before preview, after hold, after new evidence or after status query',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.send('u','Lỗi');await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.advance();await a.send('u','khoan gửi nha');await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.send('u','thêm ảnh',{photo:'https://example.test/photo'});await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.advance();await a.send('u','hồ sơ');await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.send('u','đúng rồi gửi dùm em');assert.equal(a.submits.length,1);
});
test('pending automatic preview survives restart, new profile correction never overwrites issue text, cancellation blocks send',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Lỗi upload');await a.send('u','điện thoại iOS, email ag@example.com');
  a.restart();await a.advance();assert.match(a.last(),/ag@example.com/);
  await a.send('u','ủa nay em dùng android nha');assert.match(a.last(),/Android/);
  await a.send('u','PG sai rồi, là PAN - 03');assert.match(a.last(),/PAN - 03/);
  await a.send('u','thôi bỏ đi');await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.send('u','xóa bản nháp');await a.advance();assert.equal(a.submits.length,0);
  await a.send('u','HỒ SƠ');assert.match(a.last(),/Android/);assert.match(a.last(),/ag@example.com/);
});
test('AI fallback only accepts exact quoted metadata, rejects fabricated values and preserves remaining evidence',async t=>{
  const a=setup(t,{interpret:async()=>[
    {field:'email',quote:'mail công ty email a@example.test',value:'a@example.test'},
    {field:'platform',quote:'Lỗi trên iOS',value:'Android'}
  ]});
  await a.send('u',code);await a.send('u','Phiên bản app: 3.12.0');await a.send('u','Lỗi trên iOS, mail công ty email a@example.test');await a.advance();
  assert.equal(a.previews[0].sourceText,'Lỗi trên iOS');
  await a.send('u','ok');assert.equal(a.submits[0].fields.email,'a@example.test');
  assert.notEqual(a.submits[0].fields.platform,'Android');
});
test('real timer automatically sends preview without incoming command',async t=>{
  const a=setup(t,{autoTimers:true,now:Date.now,debounceMs:35});
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');await a.send('u','Lỗi ảnh');
  const limit=Date.now()+1500;
  while(a.previews.length===0&&Date.now()<limit)await new Promise(r=>setTimeout(r,15));
  assert.equal(a.previews.length,1);
  assert.match(a.last(),/gửi .*cho đội kỹ thuật/);
  assert.equal(a.submits.length,0);
});
test('mixed labelled corrections are split and status only looks up owned reports',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Email: ag@example.com, Điện thoại: iOS, Version: 3.12.0');
  await a.send('u','Lỗi ảnh');await a.advance();
  assert.match(a.last(),/ag@example.com/);assert.match(a.last(),/3.12.0/);
  await a.send('u','ok');assert.equal(a.submits.length,1);assert.equal(a.submits[0].sourceText,'Lỗi ảnh');
  await a.send('u','lỗi gần nhất sửa chưa?');assert.match(a.last(),/Đã xử lý/);
  await a.send('v',code);await a.send('v','lỗi gần nhất sửa chưa?');assert.match(a.last(),/chưa tìm thấy/);
});
test('natural cancellation and progress question never become evidence or send; OK clears current draft only',async t=>{
  const a=setup(t);
  await a.send('u',code);
  await a.send('u','email ag@example.com, điện thoại iOS');
  await a.send('u','lỗi upload ảnh');await a.advance();
  const before=a.previews.length;
  await a.send('u','hủy đi bà');assert.match(a.last(),/bỏ bản nháp/);
  await a.send('u','sao r?');assert.match(a.last(),/chưa xóa/);
  await a.advance();assert.equal(a.previews.length,before);assert.equal(a.submits.length,0);
  a.restart();await a.send('u','ok');assert.match(a.last(),/đã bỏ bản nháp/);
  await a.send('u','Hi');assert.doesNotMatch(a.last(),/vẫn đang giữ/);
  await a.send('u','lỗi mới');await a.advance();
  assert.equal(a.previews.at(-1).sourceText,'lỗi mới');assert.match(a.last(),/ag@example.com/);
});
test('negated cancellation and cancel-related actual app error remain safe',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Hủy đơn hàng trên app không được');await a.advance();
  assert.equal(a.previews.at(-1).sourceText,'Hủy đơn hàng trên app không được');
  await a.send('u','hủy luôn nha');await a.send('u','không hủy nữa');assert.match(a.last(),/giữ bản nháp/);
  await a.send('u','sao rồi');assert.match(a.last(),/chưa gửi/);assert.equal(a.submits.length,0);
  await a.send('u','XEM');assert.match(a.last(),/Vấn đề/);
});
test('OK after unrelated profile response cannot delete a pending cancellation',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','lỗi');await a.advance();
  await a.send('u','hủy đi');await a.send('u','HỒ SƠ');await a.send('u','ok');
  assert.match(a.last(),/bỏ bản nháp/);assert.equal(a.submits.length,0);
  await a.send('u','xóa đi bà');assert.match(a.last(),/đã bỏ bản nháp/);
});

test('first evidence acknowledged once, typing best effort, default quiet window three seconds',async t=>{
  const typing=[];
  const a=setup(t,{debounceMs:undefined,typing:async chat=>{typing.push(chat);throw Error('unsupported')}});
  await a.send('u',code);const n=a.out.length;
  await a.send('u','',{photo:'https://example.test/one'});
  assert.match(a.last(),/nhận được ảnh/);
  await a.advance(1000);await a.send('u','Lỗi ảnh');
  await a.advance(2999);assert.equal(a.previews.length,0);assert.equal(a.out.length,n+1);
  await a.advance(1);assert.equal(a.previews.length,1);assert.equal(a.previews[0].stepStyle,'structured');
  assert.ok(typing.includes('chat-u'));assert.equal(a.submits.length,0);
});
test('natural removal edits source, never appends instruction, requires a new confirmation',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');
  await a.send('u','tui bị vấn đề lúc install pipe, sao gửi ảnh ko dc z?');
  await a.send('u','ủa tải lồng gì má, tải thất bại?');await a.advance();
  await a.send('u','sửa lại, bỏ chữ ủa tải lồng gì má, tải thất bại? đi');
  assert.match(a.last(),/đã sửa/);
  await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.advance();
  assert.equal(a.previews.at(-1).sourceText,'tui bị vấn đề lúc install pipe, sao gửi ảnh ko dc z?');
  assert.doesNotMatch(a.last(),/tải lồng|sửa lại/);
  await a.send('u','ok');assert.equal(a.submits.length,1);
  assert.doesNotMatch(a.submits[0].sourceText,/tải lồng|sửa lại/);
  assert.equal(a.submits[0].stepStyle,'structured');
});
test('replace, explicit description rewrite and ambiguous edits do not append commands',async t=>{
  const a=setup(t);
  await a.send('u',code);await a.send('u','Email: ag@example.test\nPhiên bản app: 3.12.0');await a.send('u','Mở app, bấm upload ảnh');await a.advance();
  await a.send('u','thay upload ảnh bằng lưu ảnh');await a.advance();
  assert.equal(a.previews.at(-1).sourceText,'Mở app, bấm lưu ảnh');
  await a.send('u','sửa lại, bỏ chữ không tồn tại đi');
  assert.match(a.last(),/chưa xác định/);await a.advance();assert.equal(a.previews.length,2);
  await a.send('u','ok');assert.equal(a.submits.length,0);
  await a.send('u','mô tả lại thành Chụp ảnh, bấm lưu');await a.advance();
  assert.equal(a.previews.at(-1).sourceText,'Chụp ảnh, bấm lưu');
  await a.send('u','ok');assert.equal(a.submits.length,1);
});
test('actual app deletion report remains evidence, not edit command',async t=>{
 const a=setup(t);await a.send('u',code);await a.send('u','Xóa app rồi tải lại thì mất ảnh');await a.advance();
 assert.equal(a.previews.at(-1).sourceText,'Xóa app rồi tải lại thì mất ảnh');
});

test('rollout: first Hello enrolls without new or old pilot code, preserves profile and owned reports across restart',async t=>{
  const a=setup(t,{pilotCode:undefined});
  await a.send('u','Hello',{name:'Quốc'});
  assert.match(a.last(),/Chào Quốc! Mình là Bot Rize/);
  assert.equal(a.previews.length,0);
  await a.send('u','Email: quoc@example.test\nPhiên bản app: 3.12.0');
  await a.send('u','Lỗi tải ảnh');await a.advance();await a.send('u','ok');
  assert.equal(a.submits.length,1);assert.equal(a.submits[0].fields.email,'quoc@example.test');
  a.restart();await a.send('u','Hello');
  assert.match(a.last(),/Chào Quốc/);
  await a.send('u','HỒ SƠ');assert.match(a.last(),/quoc@example.test/);
  await a.send('u',reportId);assert.deepEqual(a.statuses,[reportId]);
  await a.send('v',reportId);assert.equal(a.statuses.length,1);assert.match(a.last(),/Không tìm thấy/);
});
test('rollout: first photo or bug text is retained, no need for greeting or code',async t=>{
  const a=setup(t);
  await a.send('u','',{photo:'https://example.test/img',name:'Quốc'});
  assert.match(a.last(),/Chào Quốc.*Bot Rize/);assert.match(a.last(),/nhận được ảnh/);
  await a.send('u','Không tải ảnh được');await a.advance();
  assert.equal(a.previews[0].sourceText,'Không tải ảnh được');assert.equal(a.previews[0].attachmentCount,1);
  await a.send('v','App bị crash');await a.advance();
  assert.equal(a.previews[1].sourceText,'App bị crash');
  assert.equal(a.submits.length,0);
  await a.send('v','OK');assert.equal(a.submits.length,0);await a.send('v','Email: v@example.test\nPhiên bản app: 3.12.0');await a.send('v','OK');assert.equal(a.submits.length,1);
});
test('rollout: capacity capped at 50 even if configured higher, existing users keep access',async t=>{
  const a=setup(t,{maxUsers:80});
  for(let i=0;i<50;i++)await a.send('u'+i,'Hi',{name:'AG '+i});
  assert.equal(a.out.length,50);
  await a.send('u50','Hello');assert.match(a.last(),/đủ số người dùng/);
  const n=a.out.length;await a.send('u50','Hi');assert.equal(a.out.length,n);
  a.restart();await a.send('u49','Hello');assert.match(a.last(),/Chào AG 49/);
  await a.send('u51','Hello');assert.match(a.last(),/đủ số người dùng/);
  assert.equal(a.previews.length,0);
});
test('rollout: full capacity notice failure cannot stop existing users',async t=>{
  const messages=[];
  const a=setup(t,{maxUsers:1,api:async(_,b)=>{if(b.chat_id==='chat-v')throw Error('Zalo quota');messages.push(b.text)}});
  await a.send('u','Hi');await a.send('v','Hi');
  await a.send('u','Lỗi tải ảnh');await a.advance();
  assert.equal(a.previews.length,1);assert.match(messages.at(-1),/bắt buộc trước khi gửi/);
});
test('rollout still rejects unauthenticated webhooks and group messages, legacy code never appears in reports',async t=>{
  const a=setup(t);
  assert.equal(await a.send('u','Hello',{header:'invalid'}),403);
  await a.send('u','Hello',{group:true});assert.equal(a.out.length,0);
  await a.send('u',code);assert.match(a.last(),/Chào bạn/);
  await a.send('u',code);await a.send('u','Lỗi tải ảnh');await a.advance();
  assert.equal(a.previews[0].sourceText,'Lỗi tải ảnh');
});

test('required fields on Zalo: ask only missing, reject latest, remember after restart and never auto-send',async t=>{
 const a=setup(t);
 await a.send('u','Hello');await a.send('u','Lỗi upload');await a.advance();
 assert.match(a.last(),/email công ty và phiên bản app/);
 await a.send('u','ok');assert.equal(a.submits.length,0);
 await a.send('u','ag@example.test');assert.match(a.last(),/bổ sung phiên bản app/);
 await a.send('u','Phiên bản app: mới nhất');assert.match(a.last(),/bổ sung phiên bản app/);
 await a.send('u','ok');assert.equal(a.submits.length,0);
 await a.send('u','3.12.0');assert.match(a.last(),/Phiên bản app: 3.12.0/);assert.match(a.last(),/gửi báo cáo này/);
 assert.equal(a.submits.length,0);
 a.restart();await a.send('u','ok');assert.equal(a.submits.length,1);
 await a.send('u','Lỗi khác');await a.advance();assert.match(a.last(),/Phiên bản app: 3.12.0/);
 assert.match(a.last(),/ag@example.test/);assert.doesNotMatch(a.last(),/bắt buộc trước khi gửi/);
 await a.send('u','Phiên bản app: 3.13.0');await a.send('u','ok');assert.equal(a.submits[1].fields.appVersion,'3.13.0');
 await a.send('v','Lỗi');await a.advance();assert.match(a.last(),/email công ty và phiên bản app/);assert.doesNotMatch(a.last(),/ag@example.test/);
});
test('name fallback understands aliases and optional self-declared name, never leaks into evidence',async t=>{
 const a=setup(t);
 await a.send('u','Hello',{altName:'Minh Quốc'});assert.match(a.last(),/Chào Minh Quốc/);
 await a.send('v','Hello',{rawName:'Lộc'});assert.match(a.last(),/Chào Lộc/);
 await a.send('w','Hello');assert.match(a.last(),/Tên: Quốc/);
 await a.send('w','Tên: Sam');assert.match(a.last(),/lưu tên Sam/);
 a.restart();await a.send('w','Hello',{name:'Samantha'});assert.match(a.last(),/Chào Sam!/);
 await a.send('w','Lỗi upload');await a.advance();assert.equal(a.previews.at(-1).sourceText,'Lỗi upload');
});
test('screenshot-derived valid app version is shown and saved only when report is explicitly confirmed',async t=>{
 const a=setup(t,{preview:async()=>({fields:{summary:'Lỗi',appVersion:'3.14.0'},aiStatus:'analyzed'})});
 await a.send('u','Hello');await a.send('u','ag@example.test');
 await a.send('u','',{photo:'https://example.test/photo'});await a.advance();
 assert.match(a.last(),/Phiên bản app: 3.14.0/);
 await a.send('u','HỒ SƠ');assert.match(a.last(),/Phiên bản app: Chưa rõ/);
 await a.send('u','XEM');await a.send('u','ok');assert.equal(a.submits[0].fields.appVersion,'3.14.0');
 await a.send('u','HỒ SƠ');assert.match(a.last(),/Phiên bản app: 3.14.0/);
});

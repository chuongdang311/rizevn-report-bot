'use strict';
// Private-chat intake for the official Zalo Bot Platform; no group ingestion.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const API='https://bot-api.zaloplatforms.com';
const MB=1024*1024, MAX_FILES=4, MAX_BYTES=4*MB;
const sha=v=>crypto.createHash('sha256').update(String(v)).digest('hex');
const plain=v=>String(v||'').normalize('NFD').replace(/\p{Diacritic}/gu,'').replace(/đ/gi,'d').toLowerCase().trim();
const clip=(v,n)=>String(v||'').trim().slice(0,n);
const equal=(a,b)=>{const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length===y.length&&crypto.timingSafeEqual(x,y)};
function writeJSON(file,data){
  const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(data),{mode:0o600});fs.renameSync(temp,file);
}
function readJSON(file){try{return JSON.parse(fs.readFileSync(file,'utf8'))}catch(e){if(e.code==='ENOENT')return null;throw e}}
function apiClient(token){
  return async(method,body)=>{
    const r=await fetch(API+'/bot'+token+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});
    const result=await r.json();
    if(!r.ok||!result.ok)throw Object.assign(new Error('Zalo API failed'),{code:result.error_code||r.status});
    return result.result;
  };
}
function imageType(b){
  if(b.length>=3&&b[0]===255&&b[1]===216&&b[2]===255)return 'image/jpeg';
  if(b.length>=8&&b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return 'image/png';
  if(b.length>=12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return 'image/webp';
  return '';
}
function approvedMediaURL(value,hosts){
  const u=new URL(value);
  if(u.protocol!=='https:'||u.port||u.username||u.password||!hosts.some(h=>u.hostname===h||u.hostname.endsWith('.'+h)))throw Object.assign(Error('Unapproved Zalo image host'),{code:'ZALO_MEDIA_HOST_UNVERIFIED'});
  return u;
}
async function downloadImage(value,hosts){
  const url=approvedMediaURL(value,hosts);
  const r=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000)});
  if(!r.ok||!r.body||Number(r.headers.get('content-length')||0)>2*MB)throw Error('Image unavailable or too large');
  const chunks=[];let size=0;
  for await(const chunk of r.body){size+=chunk.length;if(size>2*MB){await r.body.cancel().catch(()=>{});throw Error('Image too large')}chunks.push(Buffer.from(chunk))}
  const b=Buffer.concat(chunks);const mime=imageType(b);
  if(!mime)throw Error('Unsupported image');
  return {data:'data:'+mime+';base64,'+b.toString('base64'),size:b.length};
}
function createZaloPilot({dir,token,secret,pilotCode='',requirePilotCode=false,maxUsers=requirePilotCode?5:50,hosts=['zadn.vn','zdn.vn','zalo.me','zaloapp.com','zaloplatforms.com'],api=apiClient(token),getPhoto=url=>downloadImage(url,hosts),preview,submit,getStatus,interpret=null,typing=null,debounceMs=3000,now=Date.now,autoTimers=true,logger=console}){
  if(!token||!secret||secret.length<8||(requirePilotCode&&(!pilotCode||pilotCode.length<8)))throw Error('Zalo configuration incomplete');
  maxUsers=Math.max(1,Math.min(50,Math.floor(Number(maxUsers))|| (requirePilotCode?5:50)));
  const users=path.join(dir,'users'),queue=path.join(dir,'queue');
  fs.mkdirSync(users,{recursive:true,mode:0o700});fs.mkdirSync(queue,{recursive:true,mode:0o700});
  const userFile=id=>path.join(users,sha(id)+'.json');
  const send=(chat,text)=>api('sendMessage',{chat_id:chat,text:clip(text,1950)});
  // Best-effort capacity notice, throttled per chat; provider quota may prevent delivery.
  const capacityNotices=new Map();
  async function atCapacity(chat){
    const time=now();
    if(capacityNotices.has(chat)&&time-capacityNotices.get(chat)<3600000)return;
    if(capacityNotices.size>=1000)capacityNotices.delete(capacityNotices.keys().next().value);
    capacityNotices.set(chat,time);
    try{await send(chat,'Bot Rize đang đủ số người dùng cho phép. Bạn báo lỗi qua https://rizevn-report-bot.fly.dev/ hoặc liên hệ đội hỗ trợ nhé.');}
    catch(err){logger.warn('[zalo] capacity notice unavailable',err.code||err.name);}
  }
  // Typing is best-effort and never delays a persisted event or a reply.
  const recentTyping=new Map();
  function signalTyping(chat){
    if(!typing)return;
    const time=Date.now();
    if(time-(recentTyping.get(chat)||0)<3500)return;
    recentTyping.set(chat,time);
    Promise.resolve().then(()=>typing(chat)).catch(()=>{});
  }
  const fresh=()=>({id:crypto.randomUUID(),text:'',images:[],bytes:0,manual:{},fields:null,reviewed:false,aiStatus:'unavailable'});
  const help='Bạn cứ gửi ảnh và mô tả lỗi như nhắn tin bình thường. Mình sẽ tự tổng hợp rồi hỏi bạn trước khi gửi kỹ thuật.';
  const cleanName=v=>typeof v==='string'?clip(v.replace(/[\x00-\x1f\x7f]/g,' ').replace(/\s+/g,' '),80):'';
  const userName=s=>s.preferredName||s.displayName||'';
  const validEmail=v=>typeof v==='string'&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
  const validVersion=v=>typeof v==='string'&&/^v?\d+(?:\.\d+){1,4}(?:[-+][a-z0-9.]+)?(?:\s*\(\d+\))?$/i.test(v.trim());
  const missingRequired=f=>[!validEmail(f?.email)?'email công ty':'',!validVersion(f?.appVersion)?'phiên bản app':''].filter(Boolean);
  function nextQuestion(f){
    const missing=missingRequired(f);
    if(!missing.length)return confirmationQuestion;
    return 'Bạn bổ sung '+missing.join(' và ')+' giúp mình nhé (bắt buộc trước khi gửi).'+(!validVersion(f?.appVersion)?' Phiên bản app xem trong phần thông tin ứng dụng, ví dụ 3.12.0.':'');
  }
  function greeting(s){
    const hello=userName(s)?'Chào '+userName(s)+'!':'Chào bạn!';
    const intro=hello+' Mình là Bot Rize.';
    if(s.draft&&(s.draft.text||s.draft.images.length))return intro+' Mình vẫn đang giữ báo cáo trước. Bạn có thể bổ sung ảnh hoặc mô tả.';
    return intro+' Bạn gặp lỗi gì? Chia sẻ ảnh hoặc mô tả với mình nhé.'+(missingRequired(s).length?' Email và phiên bản app cần có trước khi gửi (mình nhớ lần sau).':'')+(!userName(s)&&!s.nameHintShown?' Nếu muốn, nhắn “Tên: Quốc” để mình gọi tên bạn.':'');
  }
  const profileHelp='Email và phiên bản app bắt buộc khi gửi báo cáo; mình nhớ cho lần sau. Điện thoại/OS/Model và tên là tùy chọn. Nếu app cập nhật, nhắn phiên bản app mới nhé.';
  function profileText(s){
    return ['Thông tin đã lưu (có thể sửa):','Tên: '+(userName(s)||'Chưa rõ'),'Phiên bản app: '+(s.appVersion||'Chưa rõ'),'Email: '+(s.email||'Chưa rõ'),'Điện thoại: '+(s.platform||'Chưa rõ'),'OS: '+(s.osVersion||'Chưa rõ'),'Model: '+(s.deviceModel||'Chưa rõ'),profileHelp].join('\n');
  }
  const profileKeys=['email','platform','osVersion','deviceModel','appVersion','preferredName'];
  function saveProfile(s,patch){
    const changedDevice=(Object.hasOwn(patch,'platform')&&patch.platform!==s.platform)||(Object.hasOwn(patch,'deviceModel')&&patch.deviceModel!==s.deviceModel);
    if(changedDevice){
      if(!Object.hasOwn(patch,'osVersion'))patch.osVersion='';
      if(Object.hasOwn(patch,'platform')&&patch.platform!==s.platform&&!Object.hasOwn(patch,'deviceModel'))patch.deviceModel='';
    }
    for(const key of profileKeys)if(Object.hasOwn(patch,key))s[key]=patch[key];
  }
  const statusText={Fixed:'Đã xử lý','In Progress':'Đang xử lý','Slack Failed':'Chưa chuyển được đến kỹ thuật',Sending:'Đang gửi',Pending:'Đang chờ xử lý'};
  function summary(d){
    const f=d.fields||{},line=(label,v,n)=>label+': '+(clip(v,n)||'Chưa rõ');
    const text=[line('Vấn đề',f.summary,180),line('Các bước thực hiện',f.steps,600),line('PG/FG / Nông dân / ID',f.account,360),line('Phiên bản app',f.appVersion,100),line('Điện thoại',f.platform,30),...(f.osVersion?[line('OS (đã khai)',f.osVersion,80)]:[]),...(f.deviceModel?[line('Model (đã khai)',f.deviceModel,80)]:[]),line('Email',f.email,120),'Ảnh: '+d.images.length,'Urgency: '+(f.urgency||'Medium')];
    if(d.images.some(i=>i.size>MB))text.push('Ảnh lớn có thể chưa được AI đọc; ảnh gốc vẫn đính kèm.');
    text.push(nextQuestion(f));
    return text.join('\n');
  }
  function reviewRequest(text){
    const cmd=plain(text);
    if(['xem','/preview','xem bao cao','kiem tra bao cao'].includes(cmd))return {text:'',review:true};
    // Explicit, standalone trailing command; never interpret an ordinary word "xem" as a command.
    const match=/\s+(?:XEM|\/preview)\s*[.!?]?\s*$/.exec(text);
    return match?{text:text.slice(0,match.index).trim(),review:true}:{text,review:false};
  }
  function received(d){
    const parts=[d.text?'mô tả':'',d.images.length?d.images.length+' ảnh':''].filter(Boolean);
    return 'Đã nhận '+parts.join(' + ')+'. Mình sẽ tự tổng hợp nhé.';
  }
  function applyReviewDefaults(d){
    if(!d.fields)return;
    d.fields.urgency=d.manual.urgency||'Medium';
    // Missing steps stay empty; never copy the whole conversation into steps.
  }
  async function reviewDraft(s){
    const d=s.draft;
    if(!d||(!d.text&&!d.images.length))return 'Gửi ảnh hoặc mô tả lỗi trước. '+help;
    d.cancelPending=false;d.paused=false;d.dueAt=null;d.confirmReady=false;
    if(!d.reviewed||d.stepsPolicy!=='structured-v1'){
      signalTyping(s.chatId);
      const interval=typing?setInterval(()=>signalTyping(s.chatId),4000):null;interval?.unref?.();
      let r;
      try{r=await preview({sourceText:d.text,images:d.images.filter(i=>i.size<=MB).map(i=>i.data),attachmentCount:d.images.length,stepStyle:'structured'});}
      finally{if(interval)clearInterval(interval);}

      d.fields={...r.fields,email:s.email||'',platform:s.platform||r.fields.platform,osVersion:s.osVersion||'',deviceModel:s.deviceModel||'',appVersion:validVersion(r.fields.appVersion)?r.fields.appVersion:(s.appVersion||''),...d.manual};
      d.aiStatus=r.aiStatus;d.reviewed=true;d.stepsPolicy='structured-v1';
    }
    applyReviewDefaults(d);
    if(d.editPrevious){
      const old=d.editPrevious;delete d.editPrevious;
      const delta={summary:d.fields.summary,steps:d.fields.steps};
      for(const key of Object.keys(changeLabels))if(d.fields[key]!==old[key])delta[key]=d.fields[key];
      return changedReply(delta,d.fields);
    }
    return summary(d);
  }
  function corrections(text){
    const aliases={'os':'osVersion','os version':'osVersion','he dieu hanh':'osVersion','model':'deviceModel','may':'deviceModel','device':'deviceModel','pg':'account','fg':'account','nong dan':'account','id':'account','pg/fg':'account','version':'appVersion','app version':'appVersion','phien ban':'appVersion','phien ban app':'appVersion','ten':'preferredName','ten cua ban':'preferredName','dien thoai':'platform','email':'email','van de':'summary','cac buoc':'steps','cac buoc thuc hien':'steps','urgency':'urgency'};
    const out={};
    if(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text.trim()))return {email:clip(text,254)};
    if(['android','ios','iphone'].includes(plain(text)))return {platform:plain(text)==='android'?'Android':'iOS'};
    const lines=text.split(/\n/).filter(x=>x.trim());
    for(const line of lines){const m=/^(?:(?:sửa|chỉnh)(?:\s+lại)?\s+)?([^:]+):\s*(.*)$/i.exec(line);if(!m||!aliases[plain(m[1])])return null;
      const k=aliases[plain(m[1])];let v=m[2].trim();
      if(k==='platform'){const opt={android:'Android',ios:'iOS',iphone:'iOS',zoho:'Zoho',web:'Web','':''};v=opt[plain(v)];if(v===undefined)throw Error('Điện thoại: Android hoặc iOS.')}
      if(k==='appVersion'&&(!validVersion(v)))v='';
      if(k==='preferredName')v=cleanName(v);
      if(k==='email'&&v&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))throw Error('Email chưa đúng định dạng.');
      if(k==='urgency'){v={high:'High',medium:'Medium',low:'Low','cao':'High','trung binh':'Medium','thap':'Low'}[plain(v)];if(!v)throw Error('Urgency: High, Medium hoặc Low.')}
      out[k]=clip(v,{summary:180,account:2000,steps:6000,appVersion:100,email:254,platform:30,osVersion:80,deviceModel:80,urgency:10,preferredName:80}[k]);
    }
    return Object.keys(out).length?out:null;
  }
  // Natural phrasing is parsed conservatively. Corrections must be explicit;
  // everything not classified stays in the reporter's own issue text.
  function naturalParts(text){
    let direct;
    try{if(!/[,;]\s*(?:email|điện thoại|dien thoai|version|phiên bản|os|model|PG|FG)\b/iu.test(text))direct=corrections(text);}catch(err){if(!/[,;]/.test(text))throw err;}
    if(direct)return {patch:direct,rest:''};
    const whole=/^(?:PG|FG)\s+sai\s+rồi[, ]+\s*(?:là|la)\s+(.+)$/iu.exec(text);
    if(whole)return {patch:{account:clip(whole[1],2000)},rest:''};
    const patch={},remaining=[];
    let found=false;
    for(const segment of text.split(/[,;\n]+/)){
      const v=segment.trim();if(!v)continue;
      const p=plain(v).replace(/[.!?]+$/,'');
      const addr=v.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i)?.[0];
      if(addr&&/^(?:email(?: cua (?:em|toi|minh|tui|anh|chi))?(?: la)?[: ]*|)(?:[^\s@]+@[^\s@]+\.[^\s@]+)(?:\s+(?:nha|a|ne))?$/.test(p)){
        patch.email=addr;found=true;continue;
      }
      const platform=/^(?:(?:ua|nay|hom nay|em|anh|chi|minh|tui|toi|dang|da|xai|dung|su dung|dien thoai|may|nen tang|la|doi|sang|chuyen)\s+)*(android|ios|iphone)(?:\s+(?:nha|a|ne|roi))?$/.exec(p);
      if(platform){patch.platform=platform[1]==='android'?'Android':'iOS';found=true;continue;}
      const version=/^(?:app\s+)?(?:version|phien ban)(?:\s+app)?(?:\s+la)?[: ]+(.+)$/i.exec(p);
      if(version){
        const number=v.match(/\b\d+(?:\.\d+){1,4}(?:[-+][a-z0-9.]+)?\b/i)?.[0];
        if(number||/^(?:moi nhat|khong ro|khong biet|chua ro)(?:\s|$)/.test(version[1])){patch.appVersion=number||'';found=true;continue;}
      }
      const os=/^(?:os(?: version)?|he dieu hanh)(?: la)?[: ]+(.+)$/i.exec(p);
      if(os){patch.osVersion=clip(v.replace(/^(?:OS(?: version)?|hệ điều hành)(?: là)?[: ]+/iu,''),80);found=true;continue;}
      const model=/^(?:model|device)(?: la)?[: ]+(.+)$/i.exec(p);
      if(model){patch.deviceModel=clip(v.replace(/^(?:model|device)(?: là)?[: ]+/iu,''),80);found=true;continue;}
      const one=corrections(v);
      if(one){Object.assign(patch,one);found=true;continue;}
      remaining.push(v);
    }
    return {patch:found?patch:null,rest:found?remaining.join(', '):text};
  }
  async function parseText(text,d){
    const result=validVersion(text)?{patch:{appVersion:text.trim()},rest:''}:naturalParts(text);
    // AI is a fallback for ambiguous free-form corrections, never an authority to send/cancel.
    if(!interpret||!result.rest||!/(?:email|dien thoai|\bios\b|\bandroid\b|version|phien ban|\bpg\b|\bfg\b|\bos\b|model|sua|nham|doi)/.test(plain(result.rest)))return result;
    const spans=await interpret(result.rest,d?.fields||{});
    if(!Array.isArray(spans))return result;
    let rest=result.rest;
    const patch={...(result.patch||{})};
    for(const item of spans.slice(0,8)){
      if(!item||!['email','platform','osVersion','deviceModel','appVersion','account'].includes(item.field)||typeof item.quote!=='string'||typeof item.value!=='string'||!item.quote||!rest.includes(item.quote))continue;
      if(!plain(item.quote).includes(plain(item.value))||!item.value.trim())continue;
      let value=clip(item.value,{email:254,platform:30,osVersion:80,deviceModel:80,appVersion:100,account:2000}[item.field]);
      if(item.field==='platform'){value={android:'Android',ios:'iOS',iphone:'iOS',zoho:'Zoho',web:'Web'}[plain(value)];if(!value)continue;}
      if(item.field==='email'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value))continue;
      if(item.field==='appVersion'&&!/^\d+(?:\.\d+){1,4}(?:[-+][a-z0-9.]+)?$/i.test(value))continue;
      patch[item.field]=value;
      rest=rest.replace(item.quote,'').trim().replace(/^[,;\s]+|[,;\s]+$/g,'');
    }
    return {patch:Object.keys(patch).length?patch:null,rest};
  }
  const confirmationQuestion='Mình gửi báo cáo này cho đội kỹ thuật nhé?';
  const changeLabels={email:'Email',platform:'Điện thoại',osVersion:'OS',deviceModel:'Model',appVersion:'Phiên bản app',preferredName:'Tên',account:'PG/FG / Nông dân / ID',summary:'Vấn đề',steps:'Các bước thực hiện',urgency:'Urgency'};
  function changedReply(patch,fields){
    const lines=Object.entries(patch).map(([key,v])=>changeLabels[key]+': '+(v||'Chưa rõ'));
    return 'Mình đã cập nhật:\n'+lines.join('\n')+'\n'+nextQuestion(fields);
  }
  function markPending(d){
    d.reviewed=false;d.confirmReady=false;d.cancelPending=false;d.cancelReady=false;d.paused=false;delete d.editPrevious;d.dueAt=now()+debounceMs;
  }
  function editRequest(text){
    let v=text.trim().replace(/^(?:sửa lại|sua lai|chỉnh lại|chinh lai)[,:\s]+/iu,'');
    const trimTarget=x=>x.trim().replace(/\s+(?:đi|di|nhé|nha|giúp mình|giup minh|giúp em)[.!?]*$/iu,'').trim().replace(/^["“‘']|["”’']$/g,'');
    let m;
    if((m=/^(?:bỏ|bo|xóa|xoá|xoa)\s+(?:câu|chữ|đoạn|dòng|từ|cau|chu|doan|dong|tu)\s+(.+)$/isu.exec(v))){
      const target=trimTarget(m[1]);
      if(/^(?:cuoi|cuoi cung)$/.test(plain(target)))return {kind:'last'};
      return {kind:'remove',target};
    }
    if((m=/^(?:thay|đổi|doi)\s+(.+?)\s+(?:bằng|bang|thành|thanh)\s+(.+)$/isu.exec(v))){
      const target=trimTarget(m[1]).replace(/^(?:chữ|câu|đoạn|từ)\s+/iu,'');
      if(/^(?:toan bo )?(?:mo ta|noi dung bao cao)$/.test(plain(target)))return {kind:'all',replacement:trimTarget(m[2])};
      if(/^(?:email|dien thoai|os|model|version|phien ban|pg|fg|account)$/.test(plain(target)))return null;
      return {kind:'replace',target,replacement:trimTarget(m[2])};
    }
    if((m=/^(?:mô tả lại|mo ta lai|viết lại mô tả|viet lai mo ta)\s*(?:thành|là|thanh|la|:)\s*(.+)$/isu.exec(v)))return {kind:'all',replacement:trimTarget(m[1])};
    if((m=/^(?:không phải|khong phai)\s+(.+?)[,;]\s*(?:mà\s+)?(?:là|la)\s+(.+)$/isu.exec(v)))return {kind:'replace',target:trimTarget(m[1]),replacement:trimTarget(m[2])};
    if((m=/^(?:thêm giúp (?:em|mình)|them giup (?:em|minh)|bổ sung giúp (?:em|mình))\s+(?:là\s+)?(.+)$/isu.exec(v)))return {kind:'add',replacement:trimTarget(m[1])};
    if(/^(?:sua lai|chinh lai|sai roi|ua sai roi|khong dung roi|bo chu|xoa cau|bo doan)(?:\s|$)/.test(plain(text))&&!/^(?:sửa lại|chỉnh lại|sua lai|chinh lai)\s+(?:email|điện thoại|dien thoai|PG|FG|version|phiên bản|OS|model|vấn đề|các bước)\s*:/iu.test(text))return {kind:'clarify'};
    return null;
  }
  function uniqueReplace(value,target,replacement){
    if(!target||typeof value!=='string')return null;
    let i=value.indexOf(target);
    if(i<0||value.indexOf(target,i+target.length)>=0)return null;
    return (value.slice(0,i)+replacement+value.slice(i+target.length)).split('\n').map(line=>line.trim()).filter(Boolean).join('\n').trim();
  }
  function editDraft(d,op){
    const previous=d.fields?{...d.fields}:null;
    d.confirmReady=false;d.cancelPending=false;d.cancelReady=false;
    let updated=null;
    if(op.kind==='all')updated=op.replacement;
    if(op.kind==='add')updated=[d.text,op.replacement].filter(Boolean).join('\n');
    if(op.kind==='last'){
      const lines=d.text.trim().split('\n');
      if(lines.length>1)updated=lines.slice(0,-1).join('\n');
      else {
        const parts=d.text.match(/[^.!?]+[.!?]*/g)||[];
        if(parts.length)updated=parts.slice(0,-1).join('').trim();
      }
    }
    if(op.kind==='remove'||op.kind==='replace'){
      updated=uniqueReplace(d.text,op.target,op.replacement||'');
      if(updated===null&&d.fields&&!(d.text||'').includes(op.target)){
        const matches=['summary','steps'].filter(key=>typeof d.fields[key]==='string'&&d.fields[key].includes(op.target));
        if(matches.length===1){
          const key=matches[0],value=uniqueReplace(d.fields[key],op.target,op.replacement||'');
          if(value!==null){d.manual[key]=value;d.fields[key]=value;d.paused=false;if(d.reviewed&&d.stepsPolicy==='structured-v1'){d.dueAt=null;return {reply:changedReply({[key]:value},d.fields),ask:true};}markPending(d);return {reply:'Mình đã sửa nội dung, đang cập nhật lại báo cáo nhé.'};}
        }
      }
    }
    if(updated===null){d.paused=true;d.dueAt=null;return {reply:'Mình chưa xác định được đoạn cần sửa. Bạn nhắn lại câu cần bỏ hoặc nội dung thay thế nhé. Mình chưa gửi báo cáo.'};}
    d.text=clip(updated,12000);
    delete d.manual.summary;delete d.manual.steps;
    markPending(d);
    if(previous)d.editPrevious=previous;
    if(!d.text&&!d.images.length){d.fields=null;d.dueAt=null;return {reply:'Mình đã sửa. Bạn gửi thêm ảnh hoặc mô tả lỗi nhé.'};}
    return {reply:'Mình đã sửa nội dung, đang cập nhật lại báo cáo nhé.'};
  }
  const normalizedCommand=v=>plain(v).replace(/[.!?]+$/,'').replace(/\s+/g,' ');
  function isConfirm(cmd){
    return /^(?:gui|gui di|gui nhe|gui nha|gui giup em|gui dum em|gui giup minh|gui giup|gui dum|gui bao cao|ok gui di|ok gui|okela gui di|dung roi gui(?: di| dum em| giup em)?|ok|okay|okela|oke|dong y|dung roi|duoc|duoc nha|gui luon|\/send)$/.test(cmd);
  }
  // Only strip conversational particles when testing a complete control phrase.
  // Do not remove words from a real bug description.
  const withoutPoliteness=cmd=>cmd.replace(/(?: (?:nha|nhe|a|ne|ba|ban|giup minh|giup em|dum minh|dum em))+$/,'');
  function isHold(cmd){return /^(?:khoan gui|chua gui|dung gui|cho chut|doi chut)(?: di)?$/.test(withoutPoliteness(cmd));}
  function isCancel(cmd){return /^(?:huy(?: bao cao| ban nhap)?(?: di| luon)?|\/cancel|thoi bo(?: di| luon)?|bo di|bo luon)$/.test(withoutPoliteness(cmd));}
  function isDelete(cmd){return /^(?:xoa(?: ban nhap)?(?: di| luon)?|bo ban nhap|dong y xoa|ok xoa)$/.test(withoutPoliteness(cmd));}
  function isCancelYes(cmd){return /^(?:ok|okay|oke|okela|dong y|dung roi|duoc|u|uh|um|yes)$/.test(withoutPoliteness(cmd));}
  function isKeep(cmd){return /^(?:khong huy nua|dung huy|thoi giu lai|giu lai|khong xoa|chua huy)$/.test(withoutPoliteness(cmd));}
  function isProgress(cmd){return /^(?:sao r|sao roi|the nao roi|toi dau roi|xong chua|duoc chua|co gi chua|dang lam gi)$/.test(withoutPoliteness(cmd));}
  const cancelQuestion='Bạn muốn bỏ bản nháp hiện tại nhé? Nhắn “ok” hoặc “xóa bản nháp” để xác nhận.';
  function isStatus(cmd){return /^(?:loi|bao cao)(?: hom qua| gan nhat)? (?:sua chua|da sua chua|xu ly chua|da xu ly chua|sao roi|the nao roi)$/.test(cmd);}
  async function statusReply(s,cmd){
    let ids=s.owned||[];
    if(cmd.includes('hom qua')){
      const date=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Ho_Chi_Minh',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(now()-86400000)).replace(/-/g,'');
      ids=ids.filter(id=>id.startsWith(date));
    }
    if(cmd.includes('gan nhat'))ids=ids.slice(-1);
    if(!ids.length)return 'Mình chưa tìm thấy báo cáo nào của bạn phù hợp.';
    if(ids.length>1)return 'Bạn muốn hỏi báo cáo nào?\n'+ids.slice(-5).join('\n');
    const status=await getStatus(ids[0]);return ids[0]+' — '+(statusText[status]||status||'Chưa có trạng thái');
  }
  async function processEvent(e){
    const f=userFile(e.user),original=e.text||'',cmd=normalizedCommand(original);
    let s=readJSON(f);
    const isNew=!s,legacyCode=e.kind==='text'&&Boolean(pilotCode)&&equal(original.trim(),pilotCode);
    if(isNew){
      if(requirePilotCode&&!legacyCode)return;
      if(e.kind==='text'&&!original.trim())return;
      if(fs.readdirSync(users).filter(x=>x.endsWith('.json')).length>=maxUsers){await atCapacity(e.chat);return;}
      // Keep the same profile path and shape: rollout does not migrate or reset existing users.
      s={zaloUserId:e.user,chatId:e.chat,displayName:cleanName(e.displayName),seen:[],email:'',platform:'',osVersion:'',deviceModel:'',draft:null,owned:[]};
      writeJSON(f,s);
    }
    if(s.seen.includes(e.id))return;
    s.zaloUserId=e.user;s.chatId=e.chat;
    const receivedName=cleanName(e.displayName);if(receivedName)s.displayName=receivedName;
    let reply='',ask=false,askCancel=false;
    const request=reviewRequest(original),text=request.text;
    const d=s.draft,id=String(original.trim()).toUpperCase();
    const wasCancelReady=Boolean(d?.cancelPending&&d?.cancelReady);
    if(d)d.cancelReady=false;
    try{
      if(e.kind==='text'&&(/^\d{8}-RPT-\d{3}$/.test(id)||isStatus(cmd))){
        if(d)d.confirmReady=false;
        if(isStatus(cmd))reply=await statusReply(s,cmd);
        else if(!s.owned.includes(id))reply='Không tìm thấy báo cáo của bạn với mã này.';
        else {const status=await getStatus(id);reply=id+' — '+(statusText[status]||status||'Chưa có trạng thái');}
      }else if(e.kind==='text'&&isProgress(cmd)){
        if(d?.cancelPending){reply='Mình chưa xóa bản nháp. '+cancelQuestion;askCancel=true;}
        else if(d?.paused){reply='Mình vẫn giữ bản nháp và chưa gửi báo cáo nhé.';}
        else if(d?.reviewed){reply='Mình đã tổng hợp xong, chưa gửi đội kỹ thuật. '+nextQuestion(d.fields);ask=true;}
        else if(d&&(d.text||d.images.length)){if(!d.dueAt)d.dueAt=now()+debounceMs;reply='Mình đang tổng hợp ảnh và mô tả, chưa gửi đội kỹ thuật nhé.';}
        else if(s.owned.length)reply=await statusReply(s,'bao cao gan nhat');
        else reply='Hiện chưa có báo cáo nào. Bạn gặp lỗi gì thì gửi mình nhé.';
      }else if(e.kind==='text'&&isKeep(cmd)){
        if(d){d.cancelPending=false;d.paused=true;d.confirmReady=false;d.dueAt=null;reply='Mình giữ bản nháp hiện tại, chưa gửi báo cáo nhé.';}
        else reply='Không có bản nháp nào để giữ.';
      }else if(e.kind==='text'&&isHold(cmd)){
        if(d){d.cancelPending=false;d.confirmReady=false;d.paused=true;d.dueAt=null;reply='Được nhé, mình giữ bản nháp, chưa gửi báo cáo.';}else reply='Chưa có báo cáo nào đang chờ gửi.';
      }else if(e.kind==='text'&&((wasCancelReady&&(isCancelYes(cmd)||isCancel(cmd)))||(d?.cancelPending&&isDelete(cmd)))){
        s.draft=null;reply='Mình đã bỏ bản nháp. Bạn có thể báo lỗi mới nhé.';
      }else if(e.kind==='text'&&(isCancel(cmd)||isDelete(cmd))){
        if(d){d.cancelPending=true;d.confirmReady=false;d.dueAt=null;reply=cancelQuestion;askCancel=true;}else reply='Không có bản nháp.';
      }else if(request.review&&!text&&e.kind==='text'){
        reply=await reviewDraft(s);ask=Boolean(d?.reviewed);
      }else if(e.kind==='text'&&isConfirm(cmd)){
        if(!d)reply=s.owned.length?'Báo cáo gần nhất: '+s.owned.at(-1)+'. Gửi ảnh/mô tả để tạo báo cáo mới.':help;
        else if(d.cancelPending){reply='Mình chưa gửi. '+cancelQuestion;askCancel=true;}
        else if(!d.reviewed)reply=d.text||d.images.length?'Mình đang tổng hợp thông tin. Bạn kiểm tra báo cáo trước khi gửi nhé.':'Bạn gửi thêm ảnh hoặc mô tả lỗi trước nhé.';
        else if(missingRequired(d.fields).length){reply=nextQuestion(d.fields);d.confirmReady=false;}
        else if(!d.confirmReady||d.paused||d.stepsPolicy!=='structured-v1'){d.paused=false;reply=await reviewDraft(s);ask=true;}
        else{
          d.confirmReady=false;applyReviewDefaults(d);
          // Persist authorization state before external submission. A repeated command
          // cannot resubmit a stale or unreviewed revision.
          writeJSON(f,s);
          const r=await submit({requestId:d.id,sourceText:d.text,fields:d.fields,images:d.images.map(i=>i.data),aiStatus:d.aiStatus,stepStyle:'structured'});
          if(!r.saved||!r.reportId)throw Error('Submit not confirmed');
          s.owned=[...new Set([...s.owned,r.reportId])];s.appVersion=d.fields.appVersion;s.email=d.fields.email;s.draft=null;
          reply=(r.delivery==='sent'?'✅ Mình đã gửi báo cáo đến đội kỹ thuật.':r.delivery==='partial'?'Đã gửi nội dung, còn ảnh chưa gửi được.':'Đã lưu báo cáo, chưa xác nhận gửi kỹ thuật.')+'\nMã báo cáo: '+r.reportId;
        }
      }else if(e.kind==='text'&&['ho so','/profile'].includes(cmd)){
        if(d)d.confirmReady=false;reply=profileText(s);
      }else if(e.kind==='text'&&(legacyCode||['hi','hello','hey','alo','chao','xin chao','chao bot','chao ban','hi bot','hello bot','/start'].includes(cmd))){
        if(d)d.confirmReady=false;reply=greeting(s);if(!userName(s))s.nameHintShown=true;
      }else if(e.kind==='text'&&['tro giup','help'].includes(cmd)){
        if(d)d.confirmReady=false;reply=help+' Gõ HỒ SƠ để xem hoặc sửa thông tin đã lưu.';
      }else if(e.kind==='text'&&editRequest(text)){
        if(!d)reply='Chưa có bản nháp để sửa. Bạn gửi ảnh hoặc mô tả lỗi nhé.';
        else {const changed=editDraft(d,editRequest(text));reply=changed.reply;ask=Boolean(changed.ask);}
      }else{
        const draft=s.draft||fresh();
        const hadEvidence=Boolean(draft.text||draft.images.length);
        const nameMatch=e.kind==='text'&&/^(?:mình|tui|tôi|em|anh|chị)\s+tên\s+(?:là\s+)?([\p{L}\p{M}][\p{L}\p{M} .-]{0,79})$/iu.exec(text);
        const parsed=nameMatch?{patch:{preferredName:cleanName(nameMatch[1])},rest:''}:text?await parseText(text,draft):{patch:null,rest:''},patch=parsed.patch;
        if(patch){
          saveProfile(s,patch);
          const profileOnly=Object.keys(patch).every(key=>profileKeys.includes(key));
          if(Object.hasOwn(patch,'preferredName')&&Object.keys(patch).length===1&&!parsed.rest&&e.kind==='text'){
            reply=(userName(s)?'Mình đã lưu tên '+userName(s)+' nhé.':'Mình chưa có tên để lưu.')+(draft.reviewed?' '+nextQuestion(draft.fields):'');ask=Boolean(draft.reviewed);
          }else{
          if(!s.draft&&profileOnly&&!parsed.rest&&e.kind==='text'){
            reply='Mình đã lưu thông tin cho những lần sau. Bạn gửi ảnh hoặc mô tả lỗi nhé.';
          }else{
            const reportPatch={...patch};delete reportPatch.preferredName;
            Object.assign(draft.manual,reportPatch);
            if(draft.fields)Object.assign(draft.fields,reportPatch);
            draft.cancelPending=false;draft.paused=false;draft.confirmReady=false;s.draft=draft;
            if(draft.reviewed&&!parsed.rest&&e.kind==='text'){
              reply=changedReply(patch,draft.fields);ask=true;
            }else if(draft.text||draft.images.length)markPending(draft);
            else if(!parsed.rest&&e.kind==='text')reply='Mình đã ghi nhận thông tin. Bạn gửi ảnh hoặc mô tả lỗi nhé.';
          }
          }
        }
        if(e.kind==='image'){
          if(draft.images.length>=MAX_FILES)reply='Tối đa 4 ảnh mỗi báo cáo. Ảnh chưa được thêm.';
          else {
            const image=await getPhoto(e.photo);
            if(draft.bytes+image.size>MAX_BYTES)reply='Tổng ảnh vượt 4 MB. Ảnh chưa được thêm.';
            else {draft.images.push(image);draft.bytes+=image.size;s.draft=draft;markPending(draft);}
          }
        }
        if(parsed.rest){
          draft.text=clip([draft.text,parsed.rest].filter(Boolean).join('\n'),12000);s.draft=draft;markPending(draft);
        }
        if(request.review&&s.draft===draft&&(draft.text||draft.images.length)&&!reply){reply=await reviewDraft(s);ask=true;}
        if(!reply&&!hadEvidence&&s.draft===draft&&(draft.text||draft.images.length)){
          reply=draft.images.length?'Mình nhận được ảnh rồi nhé. Bạn cứ gửi thêm thông tin nếu có.':'Mình nhận được mô tả rồi nhé. Bạn có thể gửi thêm ảnh nếu có.';
        }
      }
    }catch(err){
      logger.warn('[zalo] pilot operation failed',err.code||err.name);
      reply=e.kind==='image'?'Chưa tải được ảnh từ Zalo. Bạn thử ảnh JPG/PNG nhỏ hơn 2 MB hoặc dùng web báo lỗi nhé.':(err.message==='Email chưa đúng định dạng.'||err.message==='Điện thoại: Android hoặc iOS.'||err.message==='Urgency: High, Medium hoặc Low.'?err.message:'Mình chưa xử lý được. Bản nháp vẫn được giữ lại, bạn thử lại nhé.');
      ask=false;askCancel=false;if(s.draft)s.draft.confirmReady=false;
    }
    if(isNew){
      if(!reply)reply=greeting(s);
      else if(!reply.startsWith('Chào '))reply=(userName(s)?'Chào '+userName(s)+'!':'Chào bạn!')+' Mình là Bot Rize.\n'+reply;
    }
    s.seen=[...s.seen,e.id].slice(-300);writeJSON(f,s);
    if(reply){if(!ask&&s.draft){s.draft.confirmReady=false;writeJSON(f,s);}await send(e.chat,reply);if(ask&&s.draft?.reviewed&&!missingRequired(s.draft.fields).length){s.draft.confirmReady=true;writeJSON(f,s);}if(askCancel&&s.draft?.cancelPending){s.draft.cancelReady=true;writeJSON(f,s);}}
  }
  let timer=null,closed=false;
  function pendingUsers(){
    return fs.readdirSync(users).filter(f=>f.endsWith('.json')).map(f=>({file:path.join(users,f),s:readJSON(path.join(users,f))})).filter(({s})=>s?.draft?.dueAt&&!s.draft.paused&&!s.draft.cancelPending);
  }
  function armTimer(){
    if(timer){clearTimeout(timer);timer=null;}
    if(!autoTimers||closed)return;
    const pending=pendingUsers();if(!pending.length)return;
    const delay=Math.max(20,Math.min(...pending.map(({s})=>s.draft.dueAt-now())));
    timer=setTimeout(()=>drain().catch(()=>logger.warn('[zalo] automatic preview failed')),delay);timer.unref?.();
  }
  async function previewDue(){
    for(const {file,s} of pendingUsers()){
      if(s.draft.dueAt>now())continue;
      if(fs.readdirSync(queue).some(f=>f.endsWith('.json')))break; // process newly received evidence first
      try{
        const reply=await reviewDraft(s);
        writeJSON(file,s);
        if(fs.readdirSync(queue).some(f=>f.endsWith('.json'))){
          // Evidence arrived while AI was working: do not deliver an outdated confirmation.
          s.draft.reviewed=false;s.draft.dueAt=now()+debounceMs;writeJSON(file,s);break;
        }
        await send(s.chatId,reply);
        if(s.draft.reviewed&&!missingRequired(s.draft.fields).length){s.draft.confirmReady=true;writeJSON(file,s);}
      }catch(err){
        logger.warn('[zalo] automatic preview failed',err.code||err.name);
        s.draft.confirmReady=false;s.draft.dueAt=null;writeJSON(file,s);
        try{await send(s.chatId,'Mình chưa tổng hợp được báo cáo. Bạn gửi thêm thông tin hoặc nhắn “xem báo cáo” để thử lại nhé.');}catch{}
      }
    }
  }
  // Preserve receipt order even when multiple events share a provider timestamp.
  let lastQueueTime=Math.max(Date.now(),...fs.readdirSync(queue).filter(f=>/^\d{16}-/.test(f)).map(f=>Number(f.slice(0,16))));
  let running=false;
  async function drain(){
    if(running||closed)return;running=true;let failed=false;
    try{
      for(;;){
        const file=fs.readdirSync(queue).filter(f=>f.endsWith('.json')).sort()[0];if(!file)break;
        const p=path.join(queue,file);
        try{await processEvent(readJSON(p));fs.unlinkSync(p)}
        catch(e){failed=true;logger.warn('[zalo] queued event failed',e.code||e.name); // keep on disk for restart; do not loop/retry-spam
          break;
        }
      }
      if(!fs.readdirSync(queue).some(f=>f.endsWith('.json')))await previewDue();
    }finally{running=false;if(!failed){armTimer();if(!closed&&fs.readdirSync(queue).some(f=>f.endsWith('.json')))setImmediate(()=>drain().catch(()=>logger.warn('[zalo] queue drain failed')));}else if(timer){clearTimeout(timer);timer=null;}}
  }
  function accept(body,header){
    if(!equal(secret,header))return 403;
    const m=body?.message;
    if(!['message.text.received','message.image.received'].includes(body?.event_name)||!m||m.from?.is_bot!==false||m.chat?.chat_type!=='PRIVATE')return 200;
    if(typeof m.from?.id!=='string'||typeof m.chat?.id!=='string'||typeof m.message_id!=='string'||!m.from.id||!m.chat.id||!m.message_id||[m.from.id,m.chat.id,m.message_id].some(x=>x.length>200))return 200;
    const kind=body.event_name==='message.image.received'?'image':'text',text=clip(kind==='image'?m.caption:m.text,12000);
    if(!fs.existsSync(userFile(m.from.id))&&requirePilotCode&&(kind!=='text'||!equal(text,pilotCode)))return 200;
    if(kind==='text'&&!text)return 200;
    if(kind==='image'&&typeof m.photo_url!=='string')return 200;
    const qfile=path.join(queue,String(lastQueueTime=Math.max(Date.now(),lastQueueTime+1)).padStart(16,'0')+'-'+sha(m.from.id+':'+m.message_id)+'.json');
    if(!fs.existsSync(qfile)&&fs.readdirSync(queue).filter(f=>f.endsWith('.json')).length>=50)return 503;
    try{writeJSON(qfile,{id:m.message_id,user:m.from.id,displayName:cleanName(m.from.display_name)||cleanName(m.from.displayName)||cleanName(m.from.name),chat:m.chat.id,kind,text,photo:kind==='image'?m.photo_url.slice(0,3000):''})}
    catch(e){if(e.code!=='EEXIST')return 503}
    if(fs.existsSync(userFile(m.from.id)))signalTyping(m.chat.id);
    setImmediate(()=>drain().catch(()=>logger.warn('[zalo] queue drain failed')));return 200;
  }
  return {accept,drain,close:()=>{closed=true;if(timer)clearTimeout(timer);}};
}
function installZalo(app,express){
  const token=process.env.ZALO_BOT_TOKEN,secret=process.env.ZALO_WEBHOOK_SECRET,pilotCode=process.env.ZALO_PILOT_CODE;
  const requirePilotCode=process.env.ZALO_REQUIRE_PILOT_CODE==='true';
  if(!token||!secret||secret.length<8||(requirePilotCode&&(!pilotCode||pilotCode.length<8)))return; // Existing web/Slack remain unchanged when disabled.
  const bot=require('./bot'),store=require('./store'),slack=require('./slack');
  const pilot=createZaloPilot({dir:path.join(process.env.DATA_DIR||__dirname,'zalo-pilot'),token,secret,pilotCode,requirePilotCode,
    // New rollout limit deliberately ignores the old pilot-only ZALO_MAX_USERS (usually 5/10).
    maxUsers:requirePilotCode?(Number(process.env.ZALO_MAX_USERS)||5):(Number(process.env.ZALO_ROLLOUT_MAX_USERS)||50),
    ...(process.env.ZALO_MEDIA_HOSTS?{hosts:process.env.ZALO_MEDIA_HOSTS.split(',').map(x=>x.trim().toLowerCase()).filter(x=>/^[a-z0-9.-]+\.[a-z]{2,}$/.test(x))}:{}),
    typing:chat=>apiClient(token)('sendChatAction',{chat_id:chat,action:'typing'}),
    interpret:require('./claude').interpretZaloMessage,preview:bot.previewReport,submit:bot.submitReport,getStatus:async id=>{const report=store.getReport(id);if(!report)return null;return await slack.getSlackReactionStatus(report.slackTs,report.slackChannel)||report.status;}});
  app.post('/zalo/webhook',express.json({limit:'128kb'}),(req,res)=>res.sendStatus(pilot.accept(req.body,req.get('X-Bot-Api-Secret-Token'))));
  setImmediate(()=>pilot.drain().catch(()=>console.warn('[zalo] queue recovery failed')));
}
module.exports={createZaloPilot,installZalo,approvedMediaURL,imageType};

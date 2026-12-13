/* v0.5.0 family sync preview. Tokens stay in memory; no third-party SDK. */
(function(){
'use strict';
const config=window.SALLIMGO_CONFIG||{};
const url=String(config.url||'').replace(/\/$/,'');
const key=String(config.key||'');
const enabled=/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)&&!!key&&!key.startsWith('sb_secret_');
let session=null, home=null, revision=-1, pending=null, busy=false, conflict=false, refreshTimer=null;
let personal=null, epoch=0;
const host=window.SallimgoHost;
const $=id=>document.getElementById(id);
const msg=t=>{$('sgStatus').textContent=t;};
const err=e=>msg('오류: '+(e.message||'요청 실패'));
const uuid=()=>crypto.randomUUID();
function render(){
 $('sgAccount').textContent=session?session.user.email:'로그인하지 않음';
 $('sgLogin').hidden=!!session; $('sgSignup').hidden=true; $('sgLogout').hidden=!session;
 $('sgSetup').hidden=!session||!!home; $('sgHome').hidden=!home;
 $('sgHomeName').textContent=home?home.name:'';
 $('sgInvite').hidden=home?.role!=='owner';
 $('sgCancel').hidden=home?.role!=='owner';
 $('sgLeave').hidden=home?.role!=='member';
 $('sgRetry').hidden=!pending||conflict;
 $('sgResolve').hidden=!pending;
 $('sgRecoverExit').hidden=!pending;
 $('sgOpen').textContent=home?'🏠 '+home.name+(pending?' · 미동기화':''):'🏠 가족 공유';
 const list=$('sgMembers');list.replaceChildren();
 for(const m of home?.members||[]){
  const row=document.createElement('div');row.textContent=m.name+(m.role==='owner'?' (관리자)':'');
  if(home.role==='owner'&&m.role!=='owner'){
   const b=document.createElement('button');b.textContent='내보내기';
   b.onclick=()=>run(async()=>{if(confirm(m.name+'의 접근 권한을 해제할까요?')){await rpc('sg_remove',{p_home:home.id,p_target:m.id});await pull();}});row.append(' ',b);
  } list.append(row);
 }
 host.lock(!!home&&(busy||!!pending||conflict));
}
function setBusy(v){busy=v; $('sgPanel').querySelectorAll('button,input').forEach(e=>e.disabled=v);render();}
async function request(path,body,auth=false){
 const headers={'apikey':key,'Content-Type':'application/json'};
 if(auth){if(!session?.access_token)throw Error('다시 로그인하세요.');headers.Authorization='Bearer '+session.access_token;}
 const response=await fetch(url+path,{method:'POST',headers,body:JSON.stringify(body),cache:'no-store',signal:AbortSignal.timeout(15000)});
 const data=await response.json().catch(()=>null);
 if(!response.ok){const e=Error(data?.message||data?.msg||data?.error_description||('HTTP '+response.status));e.status=response.status;throw e;}
 return data;
}
async function token(){
 if(!session)throw Error('로그인이 필요합니다.');
 if(Date.now()<session.expires_at*1000-60000)return;
 const old=session;
 const next=await request('/auth/v1/token?grant_type=refresh_token',{refresh_token:old.refresh_token});
 if(session!==old)throw Error('세션 변경');
 session=next;
}
async function rpc(name,body){await token();return request('/rest/v1/rpc/'+name,body,true);}
function pendingKey(){return 'sallimgo.preview.pending.v050:'+session.user.id+':'+home.id;}
function savePending(){try{localStorage.setItem(pendingKey(),JSON.stringify(pending));return true;}catch{return false;}}
function clearPending(){try{localStorage.removeItem(pendingKey());}catch{}pending=null;conflict=false;}
function exitHome(){
 epoch++;home=null;revision=-1;pending=null;conflict=false;host.setFamily(false);
 if(personal!==null){host.replace(personal);personal=null;} render();
}
async function pull(){
 if(!session||pending||host.editing())return;
 const h=await rpc('sg_home',{p_known_revision:home?revision:-1});
 if(!h){if(home){exitHome();msg('가족 접근 권한이 해제되었습니다.');}else msg('우리 집을 만들거나 초대코드를 입력하세요.');return;}
 if(!home||home.id!==h.id){
  const validated=host.validate(h.data);
  personal=host.snapshot();home=h;revision=h.revision;
  host.setFamily(true);host.replace(validated);
  try{const saved=JSON.parse(localStorage.getItem(pendingKey())||'null');if(saved&&typeof saved.op==='string'&&Number.isSafeInteger(saved.base)){pending={op:saved.op,base:saved.base,data:host.validate(saved.data)};host.replace(pending.data);conflict=false;msg('미동기화 변경을 복구했습니다. 재시도 또는 백업하세요.');}}catch{msg('임시 데이터 읽기 실패. 기존 임시 저장은 유지됩니다.');}
 } else {
  if(h.data!==null){if(host.editing())return;host.replace(host.validate(h.data));revision=h.revision;}
  home=h;
 }
 if(!pending)msg('동기화 완료 · '+new Date().toLocaleTimeString('ko-KR'));
 render();
}
async function flush(){
 if(!pending||!home)return;
 const record=pending;
 const result=await rpc('sg_save',{p_home:home.id,p_expected_revision:record.base,p_op:record.op,p_state:record.data});
 if(result.status==='conflict'){conflict=true;msg('다른 가족이 먼저 변경했습니다. 내 변경을 JSON으로 백업한 뒤 최신 재고를 불러와 다시 반영하세요.');return;}
 if(result.status!=='ok')throw Error('저장 응답 오류');
 revision=result.revision;clearPending();msg('가족 재고에 저장되었습니다.');
}
async function run(fn){if(busy)return;setBusy(true);try{await fn();}catch(e){err(e);}finally{setBusy(false);}}
host.onFamilyChange=()=>{
 if(!home||busy||pending)throw Error('동기화 중에는 변경할 수 없습니다.');
 pending={base:revision,op:uuid(),data:host.validate(host.snapshot())};
 const durable=savePending();render();
 if(!durable){msg('임시 저장 실패. 반드시 JSON 백업을 내려받으세요.');}
 run(flush);
};
$('sgOpen').onclick=()=>{$('sgPanel').showModal();if(!enabled)msg('서버 연결 전입니다. 관리자 설정이 필요합니다.');else if(session)run(pull);};
$('sgClose').onclick=()=>$('sgPanel').close();
$('sgLogin').onsubmit=e=>{e.preventDefault();if(!enabled)return msg('서버 설정이 필요합니다.');run(async()=>{
 const email=$('sgEmail').value.trim(), password=$('sgPassword').value;
 $('sgPassword').value='';
 session=await request('/auth/v1/token?grant_type=password',{email,password});
 await pull();
});};
$('sgSignup').onclick=()=>{if(!enabled)return msg('서버 설정이 필요합니다.');run(async()=>{
 const email=$('sgEmail').value.trim(),password=$('sgPassword').value;
 if(!$('sgLogin').reportValidity())return;
 $('sgPassword').value='';
 await request('/auth/v1/signup',{email,password});
 msg('가입 요청 완료. 이메일 인증 후 로그인하세요.');
});};
$('sgCreate').onclick=()=>run(async()=>{
 if(!$('sgNick').reportValidity()||!$('sgNewHome').reportValidity())return;
 const copy=confirm('이 기기의 기존 재고와 이력을 가족에게 공유할까요? 취소를 누르면 빈 공간을 생성합니다.');
 await rpc('sg_create',{p_home_name:$('sgNewHome').value.trim(),p_member_name:$('sgNick').value.trim(),p_state:copy?host.snapshot():host.fresh()});await pull();
});
$('sgJoin').onclick=()=>run(async()=>{if(!$('sgNick').reportValidity()||!$('sgCode').reportValidity())return;await rpc('sg_join',{p_code:$('sgCode').value.trim(),p_member_name:$('sgNick').value.trim()});$('sgCode').value='';await pull();});
$('sgInvite').onclick=()=>run(async()=>{const code=await rpc('sg_invite',{p_home:home.id});$('sgInviteCode').textContent=code;msg('24시간 유효한 일회용 코드입니다. 새 코드를 만들면 이전 코드는 취소됩니다.');});
$('sgCancel').onclick=()=>run(async()=>{await rpc('sg_cancel_invite',{p_home:home.id});$('sgInviteCode').textContent='';msg('초대코드를 취소했습니다.');});
$('sgLeave').onclick=()=>run(async()=>{if(pending)return msg('미동기화 변경부터 처리하세요.');if(confirm('공유 공간에서 나갈까요?')){await rpc('sg_remove',{p_home:home.id,p_target:session.user.id});exitHome();msg('개인 모드로 돌아왔습니다.');}});
$('sgLogout').onclick=()=>run(async()=>{if(pending)return msg('미동기화 변경부터 처리하세요.');try{await request('/auth/v1/logout',{},true);}catch{}session=null;exitHome();$('sgInviteCode').textContent='';msg('로그아웃했습니다.');});
$('sgRetry').onclick=()=>run(flush);
$('sgRecoverExit').onclick=()=>run(async()=>{if(!pending)return;host.backup(pending.data);if(!confirm('백업 파일을 확인하세요. 미동기화 변경은 임시 저장에 남겨두고 개인 모드로 돌아갈까요?'))return;if(!savePending())return msg('임시 저장 실패. 데이터를 잃지 않도록 백업을 확인하고 다시 시도하세요.');session=null;exitHome();$('sgInviteCode').textContent='';msg('테스트 개인 모드로 돌아왔습니다. 다시 로그인하면 미동기화 변경을 복구합니다.');});
$('sgResolve').onclick=()=>run(async()=>{
 if(!pending)return;host.backup(pending.data);
 if(!confirm('백업 파일을 확인한 뒤 내 미동기화 변경을 취소하고 서버 최신본을 가져올까요?'))return;
 const h=await rpc('sg_home',{p_known_revision:-1});
 if(!h||h.id!==home.id)throw Error('가족 접근 권한이 없습니다.');
 const validated=host.validate(h.data);clearPending();host.replace(validated);home=h;revision=h.revision;msg('최신 재고를 불러왔습니다. 필요한 변경을 다시 적용하세요.');
});
refreshTimer=setInterval(()=>{if(session&&!busy&&!pending&&!host.editing()&&!document.hidden)run(pull);},10000);
window.addEventListener('focus',()=>{if(session&&!busy&&!pending&&!host.editing())run(pull);});
window.addEventListener('online',()=>{if(session&&!busy&&pending&&!conflict)run(flush);});
render();
})();

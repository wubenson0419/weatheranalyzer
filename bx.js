// bx.js — 中文斷行（BudouX 繁中模型，和 ESP32 網頁、NUTC ST HUB 相同）：在詞跟詞之間插入零寬空白，配合 CSS keep-all 只在詞的邊界換行
'use strict';
// ---- 中文斷行（BudouX，和 ST HUB 相同的模型）：在詞跟詞之間插入零寬空白，配合 CSS keep-all，中文只會在詞的邊界換行 ----
let BX=null;const CJK=/[\u3400-\u9fff]/;
// BudouX 不認得的專有名詞：詞裡面不准斷開，詞的前後可以斷
const BX_WORDS=['海平面氣壓','氣壓','校正','溫度','濕度','露點','體感','風速','風級','預測','模型','趨勢','振幅','係數','週期','日夜','誤差','平均','外部','熱點','晶片','供電','電壓','記憶體','處理程序','看門狗','強制登入頁','氣象站','經緯度','城市代碼','回測','擬合','迴歸','加權','訓練資料','重新整理','設定','時間','小時','分鐘','天氣','下雨','陣雨','暴風雨','不穩定','穩定','上升','下降','平穩','猜中','一致','驗證','匯出','匯入','更新','網路','自動定位','位置','程式','燒錄','序列埠','資料'];
const BX_CLOSE='。，、；：」』）〉》】！？…%',BX_OPEN='「『（〈《【';   // 標點不放行首、開括號不放行尾
function bxParse(s){const m=BX,ch=[...s],n=ch.length,out=[ch[0]];
  const no=new Uint8Array(n+1);BX_WORDS.forEach(w=>{const L=[...w].length;let k=s.indexOf(w);while(k>=0){const st=[...s.slice(0,k)].length;for(let j=st+1;j<st+L;j++)no[j]=1;if(no[st]!==1)no[st]=2;if(no[st+L]!==1)no[st+L]=2;k=s.indexOf(w,k+1);}});
  const g=(t,a,b)=>a<0||b>n?0:(m[t].get(ch.slice(a,b).join(''))||0);
  for(let i=1;i<n;i++){let sc=-m.total+2*(g('UW1',i-3,i-2)+g('UW2',i-2,i-1)+g('UW3',i-1,i)+g('UW4',i,i+1)+g('UW5',i+1,i+2)+g('UW6',i+2,i+3)+
    g('BW1',i-2,i)+g('BW2',i-1,i+1)+g('BW3',i,i+2)+g('TW1',i-3,i)+g('TW2',i-2,i+1)+g('TW3',i-1,i+2)+g('TW4',i,i+3));
    if((sc>0&&no[i]!==1||no[i]===2)&&CJK.test(ch[i-1]+ch[i])&&!BX_CLOSE.includes(ch[i])&&!BX_OPEN.includes(ch[i-1]))out.push('\u200b');out.push(ch[i]);}
  return out.join('');}
const BX_SKIP=new Set(['SCRIPT','STYLE','TEXTAREA','OPTION','SELECT','INPUT']);
function bxNode(t){const p=t.parentElement;if(!p||BX_SKIP.has(p.tagName)||p.closest('.mono,.log,canvas'))return;
  const d=t.data;if(d.length<4||!CJK.test(d)||d.includes('\u200b'))return;const r=bxParse(d);if(r!==d)t.data=r;}
function bxTree(root){if(root.nodeType===3){bxNode(root);return;}if(root.nodeType!==1)return;
  const w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let t;while((t=w.nextNode()))bxNode(t);}
window.addEventListener('DOMContentLoaded',()=>{const raw=window.BUDOUX_ZH_HANT;if(!raw)return;   // 沒載入模型就照原本的換行
  BX={total:0};for(const k in raw){BX[k]=new Map(Object.entries(raw[k]));for(const v of Object.values(raw[k]))BX.total+=v;}
  ['UW1','UW2','UW3','UW4','UW5','UW6','BW1','BW2','BW3','TW1','TW2','TW3','TW4'].forEach(k=>{if(!BX[k])BX[k]=new Map();});
  bxTree(document.body);
  // 之後更新的文字（textContent／innerHTML 換掉節點）也處理；只改文字內容不會再觸發自己
  new MutationObserver(ms=>ms.forEach(m=>m.addedNodes.forEach(bxTree))).observe(document.body,{childList:true,subtree:true});});

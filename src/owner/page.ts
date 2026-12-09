import { SIGNIN_SCRIPT } from "./signin-http.js";
import { CATEGORY_WORDS, IMPLIED_BY, REASON_WORDS } from "./words.js";
import { FAVICON_LINK } from "../core/brand.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/**
 * The owner page's look ("calm light", chosen 6 Dec 2026). Three accents, each with one meaning: cobalt is
 * Signet (logo, the main action, links), amber is "needs you", red is Stop and over a limit. Everything else,
 * paid included, is navy ink on cool paper, so a question for the owner is the loudest thing on the page.
 */
const STYLE = `
:root{color-scheme:light;--page:#F3F4F7;--sheet:#fff;--sunk:#F6F7FA;--ink:#0F1A33;--ink2:#4C566E;--ink3:#7B8399;--hair:#E3E6EE;--hair2:#CDD2DE;--soft:#E6E9EF;
--cobalt:#2747E0;--cobalt-soft:#EBEFFF;--amber:#D08300;--amber-ink:#744500;--amber-soft:#FFF3DC;--red:#C2302B;--red-soft:#FCE8E6;
--display:"Bricolage Grotesque",system-ui,sans-serif;--sans:"Instrument Sans",system-ui,sans-serif;--mono:"Atkinson Hyperlegible Mono",ui-monospace,Menlo,monospace}
*{box-sizing:border-box;margin:0;padding:0;min-width:0}
[hidden]{display:none!important}
body{font:16px/1.55 var(--sans);background:var(--page);color:var(--ink);padding-bottom:140px;-webkit-font-smoothing:antialiased}
button{font:inherit;color:inherit;cursor:pointer;border:0;background:none}
button:disabled{opacity:.45;cursor:default}
a{color:var(--cobalt);text-decoration:none;font-weight:700}a:hover{text-decoration:underline}
:focus-visible{outline:3px solid var(--cobalt);outline-offset:3px;border-radius:8px}
.n{font-variant-numeric:tabular-nums lining-nums}.mono{font-family:var(--mono);font-size:12.5px}
.vh{position:absolute;left:-9999px}
.wrap{max-width:1180px;margin:0 auto;padding:0 40px}
.top{position:sticky;top:0;z-index:10;background:#F3F4F7E6;backdrop-filter:blur(12px)}
.top .wrap{display:flex;align-items:center;gap:16px;height:68px}
.mark{display:flex;align-items:center;gap:10px;font-family:var(--display);font-weight:700;font-size:20px;letter-spacing:-.02em}
.mark svg{width:28px;height:28px}
.who{display:flex;align-items:center;gap:8px;margin-left:16px;padding:6px 12px 6px 8px;border-radius:999px;background:var(--sheet);border:1px solid var(--hair);font-size:14px;white-space:nowrap}
.av{width:22px;height:22px;border-radius:50%;background:var(--ink);color:#fff;display:grid;place-items:center;font-size:12px;font-weight:700}
.dot{width:8px;height:8px;border-radius:50%;background:var(--hair2)}
.dot.wait{background:var(--amber);animation:pulse 2.2s ease-in-out infinite}.dot.work{background:var(--cobalt);animation:pulseb 2.2s ease-in-out infinite}.dot.halt{background:var(--red)}
.sp{flex:1}
.keyst,.acct{font-size:14px;color:var(--ink2);display:flex;align-items:center;gap:8px;white-space:nowrap}
.keyst svg{width:16px;height:16px}.keyst.bad{color:var(--red);font-weight:700}
.ghost{font-size:14px;font-weight:700;padding:8px 12px;border-radius:999px;border:1.5px solid var(--hair2)}
.stop{display:flex;align-items:center;gap:8px;background:var(--red);color:#fff;font-weight:700;padding:10px 18px 10px 14px;border-radius:999px;white-space:nowrap}
.stop i{width:10px;height:10px;border-radius:2px;background:#fff}
.confirm{margin-top:12px;background:var(--sheet);border-radius:20px;padding:22px 24px;box-shadow:0 0 0 1.5px var(--red);display:flex;gap:16px 24px;align-items:center;flex-wrap:wrap}
.confirm div{flex:1 1 320px}.confirm h2{font-family:var(--display);font-weight:600;font-size:22px;letter-spacing:-.02em}.confirm p{color:var(--ink2);font-size:15px;margin-top:4px}
.btn{font-weight:700;font-size:16px;padding:13px 22px;border-radius:14px;border:1.5px solid var(--hair2);white-space:nowrap}
.btn.red{background:var(--red);border-color:var(--red);color:#fff}.btn.ink{background:var(--ink);border-color:var(--ink);color:#fff}
.btn.blue{background:var(--cobalt);border-color:var(--cobalt);color:#fff;box-shadow:0 10px 24px -12px #2747E0AA}
#msg{min-height:0;margin-top:10px;font-size:14px;color:var(--ink2)}#msg:empty{display:none}
.hero{padding:44px 0 8px}
.hero h1{font-family:var(--display);font-weight:600;font-size:clamp(38px,5.4vw,68px);line-height:1.02;letter-spacing:-.035em;text-wrap:balance}
.hero p{margin-top:14px;font-size:19px;color:var(--ink2);max-width:56ch;text-wrap:pretty}
.hero .btn{margin-top:20px}
.card.now{scroll-margin-top:88px;box-shadow:0 0 0 1.5px var(--cobalt),0 24px 60px -34px #2747E066}.card.now.end{box-shadow:0 1px 2px #0F1A330D}.card.now.end.bad{box-shadow:0 0 0 1.5px var(--red)}
.nowhead{display:flex;align-items:center;justify-content:space-between;gap:12px}.now .tag{background:var(--cobalt-soft);color:var(--cobalt)}.now.end .tag{background:var(--soft);color:var(--ink)}.now.end.bad .tag{background:var(--red-soft);color:var(--red)}
.secs{font-size:14px;color:var(--ink3)}.now h2{font-family:var(--display);font-weight:600;font-size:26px;letter-spacing:-.02em;margin-top:14px}
.steps{list-style:none;margin-top:22px;display:grid}
.steps li{position:relative;display:grid;grid-template-columns:26px minmax(0,1fr);gap:14px;align-items:start;color:var(--ink2);padding-bottom:18px}
.steps li:last-child{padding-bottom:0}
.steps li::before{content:"";position:absolute;left:12px;top:30px;bottom:4px;width:2px;border-radius:2px;background:var(--hair);transform-origin:top}
.steps li:last-child::before{display:none}
.steps li.done::before{background:var(--cobalt)}
.steps li.land::before{animation:rail .6s .15s cubic-bezier(.3,.7,.2,1) both}
.steps li > span{padding-top:2px}
.steps li b{position:relative;z-index:1;width:26px;height:26px;border-radius:50%;display:grid;place-items:center;font-size:13px;font-weight:700;background:var(--cobalt);color:#fff}
.steps li.land b{animation:land .45s cubic-bezier(.2,1.5,.4,1) both}
.steps li.now{color:var(--ink);font-weight:600}
.steps li.now b{background:var(--sheet);box-shadow:inset 0 0 0 2px var(--cobalt)}
.steps li.now b::after{content:"";width:8px;height:8px;border-radius:50%;background:var(--cobalt);animation:beat 1.6s ease-in-out infinite}
.steps li.you{color:var(--amber-ink);font-weight:600}.steps li.you b{background:var(--amber-soft)}.steps li.you b::after{content:"";width:8px;height:8px;border-radius:50%;background:var(--amber);animation:pulse 2.2s ease-in-out infinite}
.steps li.bad{color:var(--red);font-weight:600}.steps li.bad b{background:var(--red)}
.steps .part{display:flex;flex-wrap:wrap;align-items:center;gap:4px 14px;margin-top:5px;font-size:13px;font-weight:500}
.steps .via{display:inline-flex;align-items:center;gap:6px;color:var(--ink3)}
.steps .via svg{width:13px;height:13px;flex:none}
.steps li.done .via{color:var(--cobalt)}.steps li.bad .via{color:var(--red)}
@media (max-width:640px){.nowstamp{width:70px;height:70px;right:16px;bottom:86px}.now.end:not(.bad) .res{padding-right:80px}}
.steps .wait{display:block;margin-top:10px;height:3px;border-radius:3px;background:var(--cobalt-soft);overflow:hidden;max-width:420px}
.steps .wait i{display:block;height:100%;width:100%;border-radius:3px;background:var(--cobalt);transform-origin:left;animation:waitfill 24s cubic-bezier(.1,.6,.3,1) both}
.steps .waitlab{display:block;margin-top:5px;font-size:12.5px;font-weight:500;color:var(--ink3)}
.now .res{margin-top:20px;font-weight:600;font-size:17px}.now.bad .res{color:var(--red)}
.now.end:not(.bad) .res{padding-right:110px}
.resl{margin:10px 0 0;padding:0 110px 0 0;list-style:none;display:grid;gap:6px;font-size:15px;color:var(--ink2)}.resl li{position:relative;padding-left:16px}.resl li::before{content:"";position:absolute;left:2px;top:.62em;width:5px;height:5px;border-radius:50%;background:var(--ink3)}
@media (max-width:640px){.resl{padding-right:0}}
.card.now{position:relative}
.nowstamp{position:absolute;right:26px;bottom:78px;width:96px;height:96px;color:var(--cobalt);transform:rotate(-12deg);opacity:.92;pointer-events:none}
.nowstamp.press{animation:press .7s cubic-bezier(.2,1.3,.4,1) both}
.health{margin-bottom:24px;padding:16px 20px;border-radius:18px;background:var(--sheet);box-shadow:inset 4px 0 0 var(--red);font-size:15px}
.health ul{margin:6px 0 0 18px;color:var(--ink2)}.health p{margin-top:6px;font-size:14px;color:var(--ink2)}
.preview{box-shadow:0 0 0 1.5px var(--hair2)}.preview.consent{box-shadow:0 0 0 1.5px var(--amber)}.preview.deny{box-shadow:0 0 0 1.5px var(--red)}.preview .tag{background:var(--sunk);color:var(--ink2)}
.verdict{margin-top:10px;font-size:18px;font-weight:600}.preview.consent .verdict{color:var(--amber-ink)}.preview.deny .verdict{color:var(--red)}
.intent{margin-top:8px;font-size:16px;color:var(--ink2)}.intent.ask{color:var(--amber-ink)}.intent.refuse{color:var(--red)}
.fix{margin-top:6px;color:var(--ink2)}a.btn{display:inline-block;text-decoration:none;color:var(--ink)}
details[data-o]{scroll-margin-top:88px}.askhead{display:flex;align-items:center;gap:12px}.glyph{width:40px;height:40px;border-radius:12px;display:grid;place-items:center;background:var(--amber-soft);color:var(--amber-ink);flex:none}.glyph svg{width:22px;height:22px}
.card.ask.k-strong{box-shadow:0 0 0 1.5px var(--amber),0 0 0 7px var(--amber-soft),0 24px 60px -30px #D0830077}
.card.ask.k-person{box-shadow:0 0 0 1.5px var(--amber),0 0 0 7px var(--amber-soft),0 24px 60px -30px #D0830077;background:linear-gradient(180deg,#FFFBF2,#fff 180px)}
.card.ask.k-age{box-shadow:none;outline:2px dashed var(--amber);outline-offset:-2px}
.card.ask.k-refund{background:linear-gradient(180deg,var(--amber-soft),#fff 150px)}.card.ask.k-refund .glyph{background:#fff}
.card.ask{scroll-margin-top:88px}.card.ask.arrive{animation:arrive 1.4s ease-out 2}
main[data-locked] .body,main[data-locked] .hero{display:none}
.sst{font-weight:600;margin-left:-2px}.sst:empty{display:none}.sst.stopped,.sst.trouble{color:var(--red)}.sst.locked,.sst.unread{color:var(--amber-ink)}
/* Signed out: the seal. Drawn from the signed rules' fingerprint, with what anyone can check on chain hanging off its edge. */
body:has(main[data-locked]) .wrap{max-width:1360px}
.sv>div:first-child{max-width:600px}
.sv{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:40px;align-items:center;min-height:calc(100vh - 68px - 140px);padding-top:12px;--acc:var(--cobalt)}
.sv[data-s=stopped],.sv[data-s=trouble]{--acc:var(--red)}.sv[data-s=locked]{--acc:var(--amber)}
.sv h1{font-family:var(--display);font-weight:600;font-size:clamp(44px,5.8vw,88px);line-height:1;letter-spacing:-.04em;text-wrap:balance}
.sv-lead{margin-top:22px;font-size:clamp(17px,1.4vw,20px);max-width:34em;color:var(--ink2);text-wrap:pretty}
.sv .btn.blue{margin-top:30px;font-size:17px;padding:15px 24px;border-radius:14px;display:inline-flex;align-items:center;gap:10px;box-shadow:0 12px 26px -14px #2747E0CC}
.sv .btn svg{width:18px;height:18px}
.sv-fine{margin-top:12px;font-size:14px;color:var(--ink3)}.sv-fine .mono{color:var(--ink2)}
#signinMsg{font-size:14px;margin-top:10px;color:var(--ink2)}#signinMsg:empty{display:none}
.sv-live{margin-top:26px;display:flex;align-items:center;gap:10px;padding:12px 16px;border-radius:14px;background:var(--sheet);border:1px solid var(--hair);font-size:14px;color:var(--ink2);width:fit-content;max-width:100%}
.sv-live b{color:var(--ink);font-weight:600}.sv-live .dot{background:var(--acc);flex:none}.sv[data-s=ready] .sv-live .dot{animation:pulseb 2.2s ease-in-out infinite}
.sv-canvas{position:relative;width:100%;aspect-ratio:860/480}
.sv-canvas>svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.sv-seal{transform-origin:240px 240px;transform-box:view-box}.sv-seal.sv-stamped{animation:svstamp .5s cubic-bezier(.3,1.4,.5,1)}
@keyframes svstamp{35%{transform:scale(1.035)}}
.sv-wave{fill:none;stroke:var(--acc);stroke-width:.45;opacity:.8;transition:stroke .4s}
.sv-hex{font-family:var(--mono);font-size:12.5px;fill:var(--ink2)}
.sv-rim{fill:none;stroke:var(--hair2)}.sv-rim2{fill:none;stroke:var(--acc);stroke-width:1.2;opacity:.55}
.sv-m{font-family:var(--display);font-weight:700;font-size:84px;letter-spacing:-.04em;fill:var(--acc)}.sv-name{font-weight:600;font-size:13px;fill:var(--ink3)}
.sv-ll{fill:none;stroke:var(--hair2);stroke-width:1.2;stroke-dasharray:var(--len);stroke-dashoffset:var(--len);transition:stroke-dashoffset .5s ease-out,stroke .3s}
.sv-ll.on{stroke-dashoffset:0}.sv-ll.ok{stroke:var(--cobalt)}.sv-ll.bad{stroke:var(--red)}
.sv-kn{fill:var(--sheet);stroke:var(--hair2);stroke-width:1.5}.sv-kn.ok{fill:var(--cobalt);stroke:var(--cobalt)}.sv-kn.bad{fill:var(--red);stroke:var(--red)}
.sv-call{position:absolute;left:60.47%;width:39.53%;transform:translateY(-50%);display:grid;grid-template-columns:minmax(0,1fr) 18px;gap:2px 10px;align-items:center;padding:12px 14px 12px 16px;border-radius:14px;background:var(--sheet);border:1px solid var(--hair);color:var(--ink);font-weight:400;opacity:.45;transition:opacity .35s,border-color .3s,box-shadow .3s}
a.sv-call:hover{text-decoration:none;border-color:var(--hair2);box-shadow:0 8px 24px -16px #0F1A3366}
.sv-call.on{opacity:1}.sv-call .t{font-weight:600;line-height:1.3}.sv-call .c{grid-column:1;font-size:13px;color:var(--ink3);line-height:1.35}
.sv-call svg{grid-row:1/3;grid-column:2;width:16px;height:16px;color:var(--ink3)}
.sv-call.bad{border-color:#E9B4B0}.sv-call.bad .t{color:var(--red)}
.sv-cap{position:absolute;left:0;width:55.8%;bottom:-44px;text-align:center;font-size:13px;color:var(--ink3);line-height:1.4}.sv-cap .mono{color:var(--ink2);white-space:nowrap}
@media (max-width:1000px){
.sv{grid-template-columns:minmax(0,1fr);gap:28px;min-height:0}
.sv-canvas{aspect-ratio:auto;justify-self:stretch;display:grid;gap:10px}
.sv-canvas>svg{position:relative;width:min(100%,380px);height:auto;aspect-ratio:1;justify-self:center}
.sv-ll,.sv-kn{display:none}.sv-call{position:static;width:100%;transform:none}.sv-cap{position:static;width:100%}
}
.ribbon{margin-top:36px;background:var(--sheet);border-radius:24px;padding:28px 32px 22px;box-shadow:0 1px 2px #0F1A330D,0 20px 40px -28px #0F1A3340}
.rhead{display:flex;align-items:flex-end;justify-content:space-between;gap:12px 20px;flex-wrap:wrap}
.big{font-family:var(--display);font-weight:600;font-size:52px;line-height:1;letter-spacing:-.03em}
.big small{font-family:var(--sans);font-size:17px;font-weight:500;color:var(--ink2);letter-spacing:0;margin-left:8px}
.rhead .if{font-size:15px;color:var(--ink2);text-align:right}.rhead .if b{color:var(--amber-ink)}
.track{position:relative;height:44px;margin-top:22px;border-radius:12px;background:repeating-linear-gradient(90deg,var(--sunk) 0 calc(10% - 1px),var(--hair) calc(10% - 1px) 10%);overflow:hidden}
.seg{position:absolute;top:0;bottom:0;padding:0 12px;font-size:14px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:block;line-height:44px;transform-origin:left;animation:grow .9s cubic-bezier(.2,.7,.2,1) both}
.seg.paid{left:0;background:var(--ink);color:#fff}
.seg.res{background:repeating-linear-gradient(135deg,var(--soft) 0 6px,var(--sunk) 6px 12px);color:var(--ink2)}
.seg.wait{background:var(--amber-soft);color:var(--amber-ink);border:2px dashed var(--amber);border-left:0;animation-delay:.25s}
.seg .over{position:absolute;right:0;top:0;bottom:0;background:repeating-linear-gradient(135deg,#C2302B33 0 5px,transparent 5px 10px);border-left:2px solid var(--red)}
.scale{position:relative;height:40px;margin-top:8px;font-size:13px;color:var(--ink3)}
.scale span{position:absolute;top:0;white-space:nowrap}
.scale .r{right:0}.scale .lim{color:var(--red);font-weight:700;top:18px;transform:translateX(-50%)}
.totals{display:flex;align-items:center;gap:16px;margin-top:4px;padding-top:16px;border-top:1px solid var(--hair);font-size:14px;color:var(--ink2);flex-wrap:wrap}
.totals b{color:var(--ink)}
.thin{flex:1 1 160px;position:relative;height:6px;border-radius:9px;background:var(--hair);overflow:hidden}
.thin i{position:absolute;top:0;bottom:0;border-radius:9px}.thin .a{left:0;background:var(--ink)}.thin .b{background:var(--amber);opacity:.45}
.note{font-size:14px;color:var(--ink2);margin-top:6px}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:32px;margin-top:32px;align-items:start}
.card{position:relative;background:var(--sheet);border-radius:24px;padding:32px;margin-bottom:24px}
.card.ask{box-shadow:0 0 0 1.5px var(--amber),0 24px 60px -30px #D0830077}
.card.alarm{box-shadow:0 0 0 1.5px var(--red)}
.tag{display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:var(--amber-soft);color:var(--amber-ink);font-weight:700;font-size:14px}
.tag.red{background:var(--red-soft);color:var(--red)}
.tag .dot{background:var(--amber);animation:pulse 2.2s ease-in-out infinite}
.card h2{margin-top:18px;font-family:var(--display);font-weight:500;font-size:34px;line-height:1.18;letter-spacing:-.02em;max-width:26ch;text-wrap:balance}
.card h2 .tok{font-weight:700}.card h2 .shop{border-bottom:2px solid var(--hair2)}
.card>p{margin-top:12px;color:var(--ink2);max-width:62ch}
.shopline{margin-top:12px;font-size:15px;color:var(--ink2);display:flex;gap:6px 14px;flex-wrap:wrap;align-items:center}
.shopline .ver{display:inline-flex;align-items:center;gap:6px;color:var(--ink);font-weight:700}.shopline svg{width:16px;height:16px}
.quote{margin-top:22px;padding:14px 18px;border-radius:14px;background:var(--sunk);font-size:15px;color:var(--ink2)}.quote b{color:var(--ink)}
.chain{list-style:none;display:flex;margin-top:24px;font-size:13px;font-weight:700}
.chain li{flex:1;position:relative;padding-top:30px;text-align:center;color:var(--ink2)}
.chain li::before{content:"\\2713";position:absolute;top:0;left:50%;transform:translateX(-50%);width:24px;height:24px;border-radius:50%;background:var(--soft);color:var(--ink);display:grid;place-items:center;font-size:13px;z-index:1}
.chain li::after{content:"";position:absolute;top:11px;left:50%;width:100%;height:2px;background:var(--soft)}
.chain li:last-child::after{display:none}
.chain li.x{color:var(--red)}.chain li.x::before{content:"\\2715";background:var(--red-soft);color:var(--red)}
.facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:1px;margin-top:26px;background:var(--hair);border-radius:14px;overflow:hidden}
.facts div{background:var(--sheet);padding:14px 16px}.facts dt{font-size:13px;color:var(--ink3)}
.facts dd{font-size:16px;font-weight:700;margin-top:2px}.facts dd span{font-weight:400;color:var(--ink2)}
.fine{margin-top:18px;font-size:14px;color:var(--ink2);max-width:62ch}
.go{display:flex;gap:12px;align-items:center;margin-top:24px;flex-wrap:wrap}
.timer{margin-left:auto;font-size:14px;color:var(--ink2);display:flex;align-items:center;gap:8px}.timer svg{width:18px;height:18px}
.small{margin-top:12px;font-size:13px;color:var(--ink3)}
.exact{margin-top:14px;font-size:13px;color:var(--ink3)}.exact summary{cursor:pointer}.exact p{font-family:var(--mono);font-size:12.5px;margin-top:6px;overflow-wrap:anywhere}
.idapp{margin-top:14px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
.idapp img{width:232px;height:232px;border-radius:12px;background:#fff;padding:8px;border:1px solid var(--hair)}.idapp p{max-width:34ch;font-size:14px}
code.cmd{display:block;margin-top:12px;padding:10px 12px;border-radius:10px;background:var(--sunk);font-family:var(--mono);font-size:13px;overflow-wrap:anywhere;user-select:all}
.day h3,.rules h3,.crew h3{font-family:var(--display);font-weight:600;font-size:24px;letter-spacing:-.02em}
.when{margin:22px 0 6px;font-size:14px;font-weight:700;color:var(--ink3)}
.log{list-style:none;position:relative}
.log::before{content:"";position:absolute;left:61px;top:8px;bottom:8px;width:2px;background:var(--hair)}
.log summary{list-style:none;cursor:pointer}.log summary::-webkit-details-marker{display:none}
.ev{display:grid;grid-template-columns:48px 28px minmax(0,1fr) auto;gap:0 12px;align-items:start;padding:10px 0;border-radius:12px}
.ev:hover p b{text-decoration:underline;text-decoration-color:var(--hair2)}
.ev time{font-size:14px;color:var(--ink3);padding-top:2px;text-align:right}
.b{width:28px;height:28px;border-radius:50%;display:grid;place-items:center;font-size:13px;font-weight:700;position:relative;z-index:1;border:3px solid var(--page)}
.b.g{background:var(--soft);color:var(--ink)}.b.a{background:var(--amber-soft);color:var(--amber-ink)}.b.r{background:var(--red-soft);color:var(--red)}.b.n{background:var(--cobalt-soft);color:var(--cobalt)}.b.q{background:var(--sunk);color:var(--ink3)}
.ev p{padding-top:2px}.ev p b{font-weight:600}.ev p span{display:block;font-size:14px;color:var(--ink2)}
.ev .amt{font-weight:700;padding-top:2px;white-space:nowrap}.ev .amt.zero{color:var(--ink3);font-weight:400}
.slip{margin:8px 0 12px 100px;position:relative;background:var(--sheet);border-radius:4px 4px 16px 16px;padding:26px 26px 22px;box-shadow:0 1px 2px #0F1A3312,0 18px 40px -26px #0F1A3355;
-webkit-mask:radial-gradient(circle 6px at 50% 0,#0000 98%,#000) 0 0/16px 100%;mask:radial-gradient(circle 6px at 50% 0,#0000 98%,#000) 0 0/16px 100%}
.slip h4{font-family:var(--display);font-weight:600;font-size:18px}.slip .sub{font-size:13px;color:var(--ink3);padding-right:90px}
.slip ol{list-style:none;margin-top:14px}
.slip li{display:grid;grid-template-columns:20px 92px minmax(0,1fr) auto;gap:10px;padding:9px 0;border-top:1px dashed var(--hair2);font-size:14px;align-items:baseline}
.slip li::before{content:"\\2713";color:var(--ink);font-weight:700}.slip li.x::before{content:"\\2715";color:var(--red)}.slip li.i::before{content:"\\2022";color:var(--ink3)}
.slip li span{color:var(--ink2)}
.acts{display:flex;gap:10px;margin-top:22px;flex-wrap:wrap;align-items:center}
.acts a{font-size:14px;font-weight:700;padding:9px 14px;border-radius:10px;border:1.5px solid var(--hair2);color:var(--ink)}
.acts a.pri{background:var(--ink);color:#fff;border-color:var(--ink)}.acts a:hover{text-decoration:none;border-color:var(--ink3)}
.stamp{position:absolute;right:22px;top:16px;width:78px;height:78px;color:var(--cobalt);transform:rotate(-12deg);opacity:.9}
.empty{color:var(--ink2);margin-top:14px}
.more{margin-top:14px;font-weight:700;color:var(--cobalt)}
.foot{margin-top:40px;font-size:13px;color:var(--ink3);max-width:70ch}
.rules{background:var(--sheet);border-radius:24px;padding:28px;position:sticky;top:92px}
.purse{margin:-6px -6px 24px;padding:18px 20px;border-radius:18px;background:var(--sunk)}.purse.low{background:var(--amber-soft)}
.purse h4{font-size:14px;font-weight:700;color:var(--ink2)}.purse.low h4{color:var(--amber-ink)}
.pbal{margin-top:4px;font-size:15px;color:var(--ink2)}.pbal b{font-family:var(--display);font-weight:600;font-size:30px;letter-spacing:-.02em;color:var(--ink);margin-right:4px}
.pnote{margin-top:4px;font-size:14px;color:var(--ink2)}.purse.low .pnote{color:var(--amber-ink);font-weight:600}
.paddr{margin-top:10px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:14px}.ghost.sm{font-size:13px;padding:5px 10px}
.habit{margin-top:8px;font-size:13px;color:var(--cobalt);background:var(--cobalt-soft);padding:8px 10px;border-radius:10px}
.rules .lede{margin-top:4px;font-size:14px;color:var(--ink3)}
.clauses{list-style:none;margin-top:18px}.clauses li{padding:12px 0;border-top:1px solid var(--hair);font-size:15px}
.mini{display:flex;align-items:center;gap:10px;margin-top:8px;font-size:13px;color:var(--ink2)}.mini span{white-space:nowrap}.mini .thin{height:5px}
.sig{margin-top:18px;padding-top:18px;border-top:1.5px solid var(--ink);display:flex;gap:12px;align-items:center}
.sig svg{width:40px;height:40px;flex:none;color:var(--cobalt)}.sig b{display:block;font-size:15px}.sig span{display:block;font-size:13px;color:var(--ink2)}
.enf{margin-top:16px;font-size:13px;color:var(--ink2);padding:12px 14px;border-radius:12px;background:var(--cobalt-soft)}.enf b{color:var(--ink)}
body:has(#cmd:not([hidden])){padding-bottom:96px}
@keyframes pulse{50%{box-shadow:0 0 0 6px #D0830022}}
@keyframes pulseb{50%{box-shadow:0 0 0 6px #2747E022}}
@keyframes grow{from{transform:scaleX(0)}}
.launch{position:fixed;right:24px;bottom:22px;z-index:20;display:flex;flex-direction:column;align-items:flex-end;gap:12px}
.lpill{display:inline-flex;align-items:center;gap:10px;max-width:min(460px,calc(100vw - 48px));padding:12px 14px 12px 18px;border-radius:999px;background:var(--ink);color:#fff;font-weight:700;font-size:15px;box-shadow:0 18px 40px -16px #0F1A3399}
.lpill span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.lpill kbd{font-family:var(--mono);font-size:12px;padding:1px 7px;border-radius:6px;background:#FFFFFF24}
.ldot{width:8px;height:8px;border-radius:50%;background:#8FA0FF;flex:none}
.launch.busy .ldot{background:#fff;animation:beat 1.6s ease-in-out infinite}.launch.you .ldot{background:var(--amber)}.launch.busy kbd{display:none}
.lpanel{width:min(460px,calc(100vw - 32px));max-height:min(72vh,680px);overflow:auto;background:var(--sheet);border-radius:22px;box-shadow:0 0 0 1px var(--hair),0 30px 70px -28px #0F1A3380;padding:20px 20px 14px;transform-origin:bottom right;animation:lopen .18s ease-out}
.lhead{display:flex;align-items:center;justify-content:space-between}.lhead h2{font-family:var(--display);font-size:22px;font-weight:600;letter-spacing:-.02em}
.lx{width:34px;height:34px;border-radius:50%;color:var(--ink2)}.lx:hover{background:var(--sunk)}
.lask{display:flex;gap:8px;margin-top:14px}.lask .btn{flex:none}
.lask input{flex:1;min-width:0;font:inherit;font-size:15px;padding:11px 14px;border-radius:12px;border:1.5px solid var(--hair2);background:var(--sunk);color:var(--ink)}
.lask input:focus{outline:none;border-color:var(--cobalt);background:var(--sheet)}
.lnote{margin-top:6px;font-size:13px;color:var(--red)}.lnote:empty{display:none}
.tg{margin-top:16px}.tg h3{font-size:13px;font-weight:700;color:var(--ink3);margin-bottom:4px}
.trow{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:12px;padding:9px 12px;margin:0 -12px;border-radius:14px}
.trow:hover{background:var(--sunk)}.trow.on{background:var(--cobalt-soft)}
.tgo{display:block;text-align:left;min-width:0;padding:0;background:none}.tgo:disabled{opacity:.5;cursor:not-allowed}
.tl{display:block;font-weight:600;font-size:15px;color:var(--ink)}
.to{display:flex;align-items:center;gap:7px;margin-top:2px;font-size:13px;color:var(--ink2)}
.to::before{content:"";width:7px;height:7px;border-radius:50%;background:var(--ink3);flex:none}
.g-pay .to::before{background:var(--cobalt)}.g-ask .to::before{background:var(--amber)}.g-refuse .to::before{background:var(--red)}
.tside{text-align:right;display:grid;justify-items:end;gap:1px}
.tamt{font-weight:700;font-size:14px;font-variant-numeric:tabular-nums}.tshop{font-size:12px;color:var(--ink3)}
.tpre{font-size:12.5px;font-weight:600;color:var(--cobalt);padding:0;background:none}.tpre:hover{text-decoration:underline}
.said{margin-top:14px;padding:12px 14px;border-radius:14px;background:var(--sunk);font-size:15px;color:var(--ink2)}.said b{color:var(--ink);margin-right:6px}
@media (max-width:640px){.launch{right:12px;left:12px;bottom:12px}.lpanel{width:100%}}
.crew{background:var(--sheet);border-radius:24px;padding:24px 28px 18px;margin-bottom:28px}
.whead{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}.whead .btn{margin:0;padding:9px 16px;font-size:14px}
.wlede{margin-top:2px;font-size:14px;color:var(--ink2)}
.wl{list-style:none;margin-top:10px}
.wr{display:grid;grid-template-columns:36px minmax(0,1fr) auto;gap:12px;align-items:center;padding:12px 0;border-top:1px solid var(--hair)}.wr:first-child{border-top:0}
.cav{width:36px;height:36px;border-radius:50%;background:var(--ink);color:#fff;display:grid;place-items:center;font-weight:700;font-size:14px}
.cav.ext{background:var(--cobalt-soft);color:var(--cobalt)}.cav.app{background:var(--sunk);color:var(--ink2);box-shadow:inset 0 0 0 1.5px var(--hair2)}
.wn{display:block;font-weight:600}.ws{display:block;font-size:13px;color:var(--ink2)}
.wend{text-align:right;font-size:13px;color:var(--ink2);display:grid;justify-items:end;gap:4px}
.wend .st{font-weight:700;color:var(--cobalt)}.wend .st.off{color:var(--red)}
.wx{font-size:13px;font-weight:600;color:var(--red);background:none;padding:0}.wx:hover{text-decoration:underline}
.wsub{margin-top:14px;font-size:13px;font-weight:700;color:var(--ink3)}
.wempty{padding:10px 0 4px;font-size:14px;color:var(--ink2)}
.cx{margin:10px 0 8px;padding:16px 18px;border-radius:16px;background:var(--sunk)}
.cx form{display:flex;gap:8px;margin-top:8px}.cx form .btn{margin:0;flex:none}
.cx input{flex:1;min-width:0;font:inherit;font-size:15px;padding:10px 14px;border-radius:12px;border:1.5px solid var(--hair2);background:var(--sheet);color:var(--ink)}
.cx input:focus{outline:none;border-color:var(--cobalt)}
.cx h5{font-size:13px;font-weight:700;margin-top:14px}.cx .cmd{margin-top:6px;font-size:12.5px;white-space:pre-wrap}
.cx .cpy{margin-top:6px;font-size:13px;font-weight:600;color:var(--cobalt);background:none;padding:0}
.cxok{font-size:14px}.cxok b{color:var(--ink)}.cxn{margin-top:12px;font-size:13px;color:var(--ink2)}.cxerr{margin-top:6px;font-size:13px;color:var(--red)}.cxerr:empty{display:none}
.asker{margin-top:-4px;margin-bottom:6px;font-size:14px;font-weight:600;color:var(--cobalt)}
.bench{margin-top:16px;border-top:1px solid var(--hair);padding-top:12px}
.bench summary{cursor:pointer;font-size:14px;font-weight:700;color:var(--ink2);list-style-position:inside}
.bench .bnote{margin-top:4px;font-size:13px;color:var(--ink3)}
@media (max-width:640px){.crew{padding:20px}.wr{grid-template-columns:32px minmax(0,1fr)}.wend{grid-column:2;text-align:left;justify-items:start}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes lopen{from{opacity:0;transform:translateY(8px) scale(.98)}}
@keyframes land{from{transform:scale(.3);opacity:0}}
@keyframes rail{from{transform:scaleY(0)}}
@keyframes beat{50%{transform:scale(.55);opacity:.55}}
@keyframes waitfill{from{transform:scaleX(0)}to{transform:scaleX(.94)}}
@keyframes press{0%{opacity:0;transform:scale(1.6) rotate(6deg)}60%{opacity:1;transform:scale(.96) rotate(-13deg)}100%{transform:scale(1) rotate(-12deg)}}
@keyframes arrive{from{outline:4px solid #D0830080;outline-offset:6px}to{outline:4px solid #D0830000;outline-offset:14px}}
@keyframes seal{from{opacity:0;transform:scale(1.4) rotate(18deg)}}
@keyframes blink{50%{opacity:.3}}
@media (prefers-reduced-motion:reduce){*{animation:none!important;transition:none!important}}
@media (max-width:900px){
.wrap{padding:0 16px}.who .t,.keyst .t,.acct{display:none}.who{margin-left:4px}
.hero{padding-top:24px}.hero p{font-size:16px}
main[data-locked]{display:block}main[data-locked] .ribbon{padding:20px;border-radius:20px}.big{font-size:40px}.rhead .if{text-align:left}.seg{font-size:12px;padding:0 8px}
.cols{grid-template-columns:minmax(0,1fr)}.rules{position:static}
.card{padding:22px}.card h2{font-size:26px}
.chain{flex-wrap:wrap;row-gap:14px}.chain li{flex:0 0 33.3%}.chain li::after{display:none}
.facts{grid-template-columns:minmax(0,1fr)}.go .btn{flex:1 1 100%}.timer{margin-left:0}
.slip{margin-left:0;padding:22px 18px}.slip li{grid-template-columns:20px minmax(0,1fr)}.slip li span,.slip li a{grid-column:2}
.stamp{width:64px;height:64px;right:10px;top:10px}
}
`;

/** A wax-seal outline: `n` scallops around a circle. */
/** `token` set: the local page (per-run token inline). Undefined: the public page, which signs in with the wallet first. */
export function ownerPageHtml(token: string | undefined, agentName: string, walletBundle = false): string {
  const a = esc(agentName);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signet · ${a}</title>${FAVICON_LINK}
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,400..700&family=Instrument+Sans:wght@400;500;600;700&family=Atkinson+Hyperlegible+Mono:wght@400&display=swap">
<style>${STYLE}</style></head><body>
<header class="top"><div class="wrap">
<div class="mark"><svg viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="14" fill="none" stroke="currentColor" stroke-width="2.5"/><circle cx="16" cy="16" r="8" fill="none" stroke="#2747E0" stroke-width="2.5"/><circle cx="16" cy="16" r="2.5" fill="#2747E0"/></svg>Signet</div>
<div class="who" id="who"><span class="av" aria-hidden="true">${esc(agentName.slice(0, 1).toUpperCase())}</span><span class="t">${a}, your shopping agent</span><span class="dot" id="dot" aria-hidden="true"></span><span class="sst" id="sst"></span></div>
<span class="sp"></span>
<span class="keyst" id="keySt"></span>
<span class="acct" id="acct"></span><button class="ghost" id="signoutBtn" hidden>Sign out</button>
<button class="stop" id="stopBtn" hidden><i aria-hidden="true"></i><span id="stopWord">Stop ${a}</span></button>
</div></header>
<div class="wrap">
<div class="confirm" id="stopbox" hidden><div><h2 id="stopTitle">Stop ${a} everywhere?</h2><p id="stopText"></p></div>
<button class="btn red" id="stopConfirm">Stop ${a}</button><button class="btn" id="cancelBtn">Cancel</button></div>
<p id="msg" role="status" aria-live="polite"></p>
</div>
<main class="wrap">
<section class="hero"><h1 id="title">${a}</h1><p id="lead">Loading…</p><button class="btn blue" id="resumeBtn" hidden>Resume ${a}</button></section>
<section class="sv" id="signin" data-s="ready" hidden aria-labelledby="svH">
<div><h1 id="svH">${a} works for you.</h1>
<p class="sv-lead" id="svLead">Anyone can check that on Concordium. Only you can see inside: what it spent, your rules, and anything waiting for you.</p>
<button class="btn blue" id="signinBtn"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="2.5" y="5" width="15" height="11" rx="2.5"/><path d="M13.5 10.5h1.5M2.5 8h15"/></svg>Sign in with your wallet</button>
<p class="sv-fine" id="svFine">A one-time signature from the account that signed ${a}’s rules. No money moves.</p>
<p id="signinMsg" role="status" aria-live="polite"></p>
<p class="sv-live" id="svLive" hidden><span class="dot" aria-hidden="true"></span><span id="svLiveT"></span></p></div>
<div class="sv-canvas" id="svCanvas" role="group" aria-label="${a}’s seal, and what anyone can check on Concordium"></div>
</section>
<div class="body">
<section class="ribbon" id="ribbon" aria-label="Spending today"></section>
<div class="cols"><div>
<div id="health" role="status"></div><div id="preview"></div><div id="now"></div><p class="vh" id="nowSay" aria-live="polite"></p>
<div id="approvals"></div>
<div id="alert" role="alert"></div>
<div id="keybox"></div>
<section class="crew" id="crew" aria-labelledby="crewTitle" hidden></section>
<section class="day" aria-labelledby="dayTitle"><h3 id="dayTitle">${a}'s day</h3><div id="orders"></div><button class="more" id="moreBtn" hidden>Show earlier days</button></section>
<p class="foot" id="foot"></p>
</div><aside class="rules" id="rules" aria-label="Your rules"></aside></div>
</div>
</main>
<div class="launch" id="cmd" hidden><div class="lpanel" id="askPanel" role="dialog" aria-labelledby="askTitle" hidden><div class="lhead"><h2 id="askTitle">Ask ${a}</h2><button class="lx" id="askClose" aria-label="Close">✕</button></div><form class="lask" id="askForm" hidden><label class="vh" for="askText">Tell ${a} what to buy</label><input id="askText" maxlength="300" autocomplete="off" placeholder="Tell ${a} what to buy, in your own words"><button class="btn blue" type="submit">Ask</button></form><p class="lnote" id="askNote" role="status" aria-live="polite"></p><details class="bench" id="bench"><summary>Test bench: scenarios to try</summary><p class="bnote">Each one runs a real purchase on testnet, to see a rule at work.</p><div id="tasks"></div></details></div><button class="lpill" id="askBtn" aria-expanded="false" aria-controls="askPanel"><i class="ldot" aria-hidden="true"></i><span id="feed" aria-live="polite">Ask ${a}</span><kbd aria-hidden="true">/</kbd></button></div>
${walletBundle ? '<script src="/owner-wallet.js"></script>' : ""}
<script>
let TOKEN = ${JSON.stringify(token ?? null)};
const SIGNIN = ${token === undefined};
${SIGNIN_SCRIPT}
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const REASONS = ${JSON.stringify(REASON_WORDS).replace(/</g, "\\u003c")};
const CATS = ${JSON.stringify(CATEGORY_WORDS)}, IMPLIED = ${JSON.stringify(IMPLIED_BY)};
const say = (r) => { const [k, v] = String(r).split(":"); return esc(v && CATS[k] ? v + ", " + CATS[k] : (REASONS[k] || k.replace(/_/g, " ")) + (v ? " (" + v + ")" : "")); };
/** Reasons as one phrase: no repeats, nothing another reason already says (same rule as words.ts reasonList). */
const sayAll = (rs) => { const all = [...new Set(rs.map(String))], keys = new Set(all.map((c) => c.split(":")[0])); return all.filter((c) => !(IMPLIED[c.split(":")[0]] && keys.has(IMPLIED[c.split(":")[0]]))).map(say).join(", "); };
const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
let S;
const B = (v) => { try { return BigInt(v || 0); } catch { return 0n; } };
const num = (atomic) => {
  if (atomic === undefined || atomic === "") return "–";
  const neg = B(atomic) < 0n, d = S.decimals, s = (neg ? -B(atomic) : B(atomic)).toString().padStart(d + 1, "0");
  const whole = s.slice(0, -d), frac = s.slice(-d).replace(/0+$/, "");
  return (neg ? "-" : "") + whole + (frac ? "." + frac.padEnd(2, "0") : ".00");
};
const amt = (atomic) => num(atomic) + " " + S.limits.asset;
const short = (h) => h ? h.slice(0, 6) + "…" + h.slice(-4) : "";
const hm = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const pct = (part, whole) => whole > 0n ? Math.max(0, Math.min(100, Number(part * 10000n / whole) / 100)) : 0;
const AGENT = () => esc(S.agentName);
const txLink = (tx, word) => tx ? (S.links[tx] ? '<a class="mono" href="' + esc(S.links[tx]) + '" target="_blank" rel="noopener">' + esc(word ? word + " " : "") + short(tx) + '</a>' : '<span class="mono">' + short(tx) + '</span>') : "";
const items = (o) => o && o.items && o.items.length ? o.items.map((l) => (l.qty > 1 ? l.qty + " × " : "") + l.name).join(", ") : "";
const what = (c) => String(c.summary || "").replace(/(\\d+)x /g, "$1 × ");

const html = {};
function setHTML(id, h) { if (html[id] !== h) { html[id] = h; $(id).innerHTML = h; } }
const netToday = () => { const n = B(S.today.spent) - B(S.today.refunded); return n > 0n ? n : 0n; };
// The total limit counts everything paid out under these rules; a refund does not give it back.
const netAll = () => B(S.lifetime.spent);
const payAsk = () => S.approvals.find((x) => x.card && x.card.kind === "payment" && x.card.amount);
/** The waiting order an approval is about: same shop and amount, still waiting on the owner. */
const orderFor = (c) => S.orders.find((o) => o.status === "waiting" && o.approval && o.approval.approved === undefined && (o.merchant.brand === c.merchant || o.merchant.badge === c.merchant) && (!c.amount || o.total === c.amount));
const TAG = { per_payment_limit_exceeded: "over your one-payment limit", daily_limit_exceeded: "over your daily limit", hard_limit_exceeded: "over your total limit", velocity_limit_exceeded: "too many payments this hour", category_needs_consent: "a category you approve yourself" };

function hero() {
  const L = S.limits, c = S.credentialState, A = AGENT(), first = S.approvals[0], K = S.agentKey;
  if (c === "revoked") return [A + " is stopped.", "Every shop reads this on Concordium and refuses " + A + ", wherever it shops. Ask " + A + " to buy something to see it refused, then resume when you are ready."];
  if (c === "expired") return [A + "'s rules have expired.", "Shops refuse " + A + " until you sign new rules."];
  if (c === "unverifiable") return [A + "'s Stop switch can't be checked.", "Shops refuse " + A + " while its status can't be read on Concordium, so nothing is paid. This usually clears in a minute."];
  if (first) {
    const k = first.card ? first.card.kind : "payment";
    if (k === "age") return [A + " is waiting for you.", esc(first.card.summary) + " Nothing is bought until you prove it."];
    if (k === "person") return ["One more step.", "You approved in your wallet. Confirm in the Concordium ID app on your phone that it was you, and " + A + " pays."];
    if (k === "refund") return [A + " is waiting for you.", "Part of an order did not arrive. " + A + " wants to ask " + esc(first.card.merchant || "the shop") + " for money back, with your approval."];
    const r = first.card && first.card.reasons[0] ? (TAG[String(first.card.reasons[0]).split(":")[0]] || say(first.card.reasons[0])) : "outside your rules";
    return [A + " is waiting for you.", "It found " + (first.card ? esc(what(first.card)) : "what you asked for") + ", but it is " + r + ". Nothing is paid until you decide."];
  }
  if (K && K.holder !== "file" && K.state === "locked") return [A + " can't pay yet.", "Its payment key is locked in Concordium's signer. A person has to unlock it on the machine where " + A + " runs."];
  if (S.alert) return ["Check on " + A + ".", S.alert.refused + " of " + S.alert.attempts + " purchases were refused recently. Refused purchases are not paid, but it may be worth a look."];
  if (S.busy) { const t = S.tasks.find((x) => x.running); return [A + " is working on it.", t ? "You asked: " + esc(t.label) + "." : "One task at a time."]; }
  const W = S.wallet;
  if (W && W.balance !== undefined && B(W.balance) === 0n) return [A + " can't pay: its wallet is empty.", "Send " + esc(W.asset) + " to " + A + "'s wallet (the address is in the wallet box). Until then " + A + " can look, but not buy."];
  return [A + " is ready.", A + " can spend up to " + esc(amt(L.perPayment)) + " a payment and " + esc(amt(L.daily)) + " a day without asking you. Anything more comes to you first."];
}

function ribbon() {
  const L = S.limits, daily = B(L.daily), net = netToday(), res = B(S.today.reserved), p = payAsk();
  const ask = p ? B(p.card.amount) : 0n;
  const room = daily > net + res ? daily - net - res : 0n;
  const shown = ask > room ? room : ask;
  const wPaid = pct(net, daily), wRes = pct(res, daily), wWait = pct(shown, daily);
  let over = 0n;
  const rs = p ? p.card.reasons.map((r) => String(r).split(":")[0]) : [];
  if (rs.includes("per_payment_limit_exceeded") && ask > B(L.perPayment)) over = ask - B(L.perPayment);
  if (rs.includes("daily_limit_exceeded") && net + res + ask > daily) { const o = net + res + ask - daily; if (o > over) over = o; }
  const overW = shown > 0n ? pct(over > shown ? shown : over, shown) : 0;
  const lim = rs.includes("per_payment_limit_exceeded") ? pct(net + res + B(L.perPayment), daily) : 0;
  const after = B(S.today.remaining) > ask ? B(S.today.remaining) - ask : 0n;
  const label = "Today's " + amt(L.daily) + ": " + amt(net) + " paid" + (res ? ", " + amt(res) + " set aside for sub-agents" : "") + (p ? ", " + amt(ask) + " waiting for you" : "") + ".";
  const hard = B(L.hard), all = netAll();
  return '<div class="rhead"><div><div class="big n">' + num(S.today.remaining) + '<small>' + esc(L.asset) + ' left today</small></div>' +
    (B(S.today.refunded) > 0n ? '<p class="note">' + esc(amt(S.today.refunded)) + ' came back today and is counted again.</p>' : "") + '</div>' +
    (p ? '<div class="if">If you approve: <b class="n">' + num(after) + ' left today</b></div>' : "") + '</div>' +
    '<div class="track" role="img" aria-label="' + esc(label) + '">' +
    (net ? '<div class="seg paid" style="width:' + wPaid + '%">' + (wPaid > 7 ? num(net) : "") + '</div>' : "") +
    (res ? '<div class="seg res" style="left:' + wPaid + '%;width:' + wRes + '%">' + (wRes > 18 ? "Sub-agents " + num(res) : "") + '</div>' : "") +
    (p && shown ? '<div class="seg wait" style="left:' + (wPaid + wRes) + '%;width:' + wWait + '%">' + (wWait > 22 ? esc(p.card.merchant || "Waiting") + " " + num(ask) + ", waiting" : "") + (overW ? '<span class="over" style="width:' + overW + '%"></span>' : "") + '</div>' : "") +
    '</div><div class="scale" aria-hidden="true"><span>' + (net ? "Paid today " + num(net) : "Nothing paid today") + '</span>' +
    (lim > 12 && lim < 88 ? '<span class="lim" style="left:' + lim + '%">One payment stops at ' + num(L.perPayment) + '</span>' : "") +
    '<span class="r">' + num(L.daily) + ' a day</span></div>' +
    '<div class="totals"><span>All time</span><div class="thin"><i class="a" style="width:' + pct(all, hard) + '%"></i>' + (ask ? '<i class="b" style="left:' + pct(all, hard) + '%;width:' + pct(ask, hard) + '%"></i>' : "") + '</div><span><b class="n">' + num(all) + '</b> of ' + num(L.hard) + ' spent</span></div>';
}

const GLYPH = {
  payment: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 16a8 8 0 0 1 16 0"/><path d="M12 16l4-5"/><path d="M18.5 9.5l1.5-1"/></svg>',
  strong: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="6" width="9" height="12" rx="2"/><rect x="12" y="4" width="9" height="16" rx="2"/><path d="M15 15h3"/></svg>',
  person: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="6" y="2.5" width="12" height="19" rx="3"/><circle cx="12" cy="10" r="2.5"/><path d="M8.5 16a4 4 0 0 1 7 0"/></svg>',
  age: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2"/><path d="M6 16a3 3 0 0 1 6 0M15 10h3M15 14h3"/></svg>',
  refund: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 7H4v5"/><path d="M4 12a8 8 0 1 0 2.3-5.6L4 8"/></svg>',
};
let shownApprovals = null;
const seenAsks = new Set();
/** Outside systems that failed recently, in words: shown only while it matters, so a refusal has its cause. */
function renderHealth() {
  const A = AGENT(), K = S.agentKey, H = S.health || [];
  const say = { chain: "Concordium did not answer some checks", registry: "Concordium's Agent Registry did not answer", witness: "The independent service that checks the shop's records did not answer" };
  const lines = H.map((h) => say[h.service] + (/429/.test(h.detail) ? " (too many requests)" : "") + ", " + ago(h.at) + ".");
  if (K && K.holder !== "file" && K.state === "locked") lines.unshift(A + "'s key is locked, so it cannot pay until someone unlocks it on the server.");
  setHTML("health", lines.length ? '<section class="health"><b>' + (H.length ? "Something outside Signet is not answering." : A + " cannot pay right now.") + '</b><ul>' + lines.map((l) => "<li>" + esc(l) + "</li>").join("") + '</ul>' + (H.length ? '<p>' + A + ' refuses rather than guess, and never pays for the same order twice. Nothing for you to fix: try again in a minute.</p>' : "") + '</section>' : "");
}
function ago(iso) { const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000)); return s < 60 ? s + " seconds ago" : Math.round(s / 60) + " minutes ago"; }
let closedRun = null, showNow = false;
/** What the task card showed last (per run), so a re-render animates only what changed. */
let trail = null;
/** The proof mark beside each step's Concordium part: Signet's ring. */
const VIA = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="8" cy="8" r="2.6" fill="currentColor"/></svg>';
/** The receipt stamp pressed onto a finished purchase: the same mark as the receipts and the public seal. */
function nowStamp(press) {
  return '<svg class="nowstamp' + (press ? " press" : "") + '" viewBox="0 0 120 120" aria-hidden="true"><defs><path id="ring-now" d="M60 60m-44 0a44 44 0 1 1 88 0a44 44 0 1 1-88 0"/></defs><circle cx="60" cy="60" r="56" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="60" cy="60" r="33" fill="none" stroke="currentColor" stroke-width="1.5"/><text font-family="Instrument Sans" font-size="10.5" font-weight="700" fill="currentColor" letter-spacing="1.2"><textPath href="#ring-now">signed receipt · anyone can check it ·</textPath></text><path d="M47 61l9 9 17-18" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
}
/** "What would the agent do?": the task checked against the owner's rules, nothing bought or written. */
function renderPreview(id, label, P) {
  const A = AGENT(), W = S.wallet;
  if (!P) return setHTML("preview", "");
  if (!P.supported) return setHTML("preview", '<section class="card now preview"><span class="tag">Preview</span><h2>' + esc(label) + '</h2><p class="intent">This task involves another agent, so a preview cannot price it. Run it to see every step.</p><div class="go"><button class="btn" data-unpreview="1">Close</button></div></section>');
  const amount = num(P.amount) + " " + esc(P.asset);
  const why = (P.reasons || []).filter((r) => r !== "within_mandate").map(say).join(", ");
  const verdict = P.decision === "allow" ? (P.ageCheck ? "Within your rules: " + A + " would pay once you prove you are " + P.ageCheck + "+." : A + " would pay without asking you.")
    : P.decision === "consent" ? A + " would ask you first, because it is " + why + "." + (P.strong ? " It is a big purchase, so you would approve twice: in your wallet, then as a verified person in the ID app." : "")
    : A + " would not buy it: " + why + ".";
  const after = P.decision !== "deny" ? " Today after this: " + num(P.todayAfter) + " of " + num(S.limits.daily) + " " + esc(P.asset) + "." : "";
  const short = W && W.balance !== undefined && B(W.balance) < B(P.amount) ? '<p class="fix">But ' + A + "'s wallet holds " + num(W.balance) + " " + esc(W.asset) + ": not enough to pay for it.</p>" : "";
  const age = P.ageCheck && P.decision === "consent" ? '<p class="fix">' + esc(P.shop) + " would also ask you to prove you are " + P.ageCheck + "+ (in your wallet; nothing else is shared).</p>" : "";
  setHTML("preview", '<section class="card now preview ' + P.decision + '"><div class="nowhead"><span class="tag">Preview: nothing is bought</span></div><h2>' + esc(label) + '</h2>' +
    '<p class="intent">' + (P.lines || []).map((l) => l.qty + " × " + esc(l.name)).join(", ") + ": " + amount + " at " + esc(P.shop) + ".</p>" +
    '<p class="verdict">' + verdict + after + '</p>' + age + short +
    '<p class="pnote">Based on ' + esc(P.shop) + "'s listed prices and your spending so far. The real purchase checks the shop, the price and your rules again.</p>" +
    '<div class="go">' + (P.decision !== "deny" ? '<button class="btn blue" data-task="' + esc(id) + '">Do it</button>' : "") + '<button class="btn" data-unpreview="1">Close</button></div></section>');
  const el = document.querySelector(".card.preview"), r = el && el.getBoundingClientRect();
  if (r && (r.top < 80 || r.top > innerHeight - 200)) el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
}
/** What the agent is about to do, said as soon as it knows the price: so an ask is never a surprise. */
function intentLine(P) {
  // The external (Ethereum-key) agent pays under its own signed mandate, not as Moss.
  const I = P.intent, A = P.taskId === "external" ? "your external agent" : AGENT();
  if (!I) return "";
  const where = esc(I.amount) + (I.shop ? " at " + esc(I.shop) : "") + ".";
  const after = I.todayAfter ? " Today after this: " + esc(I.todayAfter) + " of " + num(S.limits.daily) + "." : "";
  const next = I.expect === "pay" ? " Within your rules, so " + A + " pays without asking you." + after
    : I.expect === "ask" ? " Outside your rules (" + esc(I.why || "") + "), so " + A + " asks you first." + after
    : I.expect === "refuse" ? " Against your rules (" + esc(I.why || "") + "), so " + A + " will not buy it." : "";
  return '<p class="intent' + (I.expect ? " " + I.expect : "") + '">' + where + next + '</p>';
}
/** When it went wrong: what the owner can do about it, as one sentence and one button. */
function fixLine(P) {
  const A = AGENT(), W = S.wallet;
  if (P.fix === "topup") return '<p class="fix">Send ' + esc((W && W.asset) || "money") + " to " + A + "'s wallet, then try again." + '</p>';
  if (P.fix === "missed") return '<p class="fix">You did not answer in time, so nothing was paid. Ask again when you can approve.</p>';
  if (P.fix === "retry") return '<p class="fix">Concordium or the shop did not answer in time. Nothing was paid; trying again in a minute usually works.</p>';
  return "";
}
function fixButtons(P) {
  const W = S.wallet;
  if (P.fix === "topup") return (W && W.address ? '<button class="btn blue" data-copy="' + esc(W.address) + '">Copy ' + AGENT() + "'s address</button>" : "") + (S.topUpUrl ? '<a class="btn" href="' + esc(S.topUpUrl) + '" target="_blank" rel="noopener">Get ' + esc((W && W.asset) || "funds") + '</a>' : "");
  if ((P.fix === "retry" || P.fix === "missed") && P.taskId) return '<button class="btn blue" data-task="' + esc(P.taskId) + '">' + (P.fix === "missed" ? "Ask me again" : "Try again") + '</button>';
  return "";
}
function renderNow() {
  const P = S.progress, A = AGENT();
  if (!P || closedRun === P.since || (P.ended && P.ok && Date.now() - Date.parse(P.ended) > 180e3)) { setHTML("now", ""); return; }
  const end = Boolean(P.ended), bad = end && !P.ok;
  const secs = Math.max(0, Math.round(((end ? Date.parse(P.ended) : Date.now()) - Date.parse(P.since)) / 1000));
  const icon = { done: "✓", bad: "✕", now: "", you: "" };
  // Only what changed since the last render animates: a tick lands, the rail fills, the stamp presses once.
  const prev = trail && trail.since === P.since ? trail : null, nowAt = prev ? prev.nowAt : {};
  P.steps.forEach((x, i) => { if (x.state === "now" && !nowAt[i]) nowAt[i] = Date.now(); });
  const justEnded = Boolean(prev && !prev.ended && end);
  // Each step names the Concordium part doing the work; a payment or anchored request links to the explorer.
  // A slow step ("... (10 to 30 seconds)") shows its wait as a line that fills over the expected time.
  const steps = P.steps.map((x, i) => {
    const landed = prev && (x.state === "done" || x.state === "bad") && prev.states[i] !== x.state;
    const m = /\\s*\\((?:about )?(\\d+)(?: to (\\d+))? seconds\\)$/.exec(x.text), text = m ? x.text.slice(0, m.index) : x.text;
    const wait = m && x.state === "now" && !end ? '<span class="wait"><i data-wait="' + i + '" data-dur="' + (m[2] ? Number(m[2]) * 0.8 : Number(m[1]) * 1.2) + '"></i></span><span class="waitlab">Usually ' + esc(m[2] ? m[1] + " to " + m[2] : "about " + m[1]) + ' seconds</span>' : "";
    return '<li class="' + x.state + (landed ? " land" : "") + '"><b aria-hidden="true">' + icon[x.state] + '</b><span>' + esc(text) +
      (x.chip || x.link ? '<span class="part">' + (x.chip ? '<span class="via">' + VIA + esc(x.chip) + '</span>' : "") + (x.link ? '<a href="' + esc(x.link) + '" target="_blank" rel="noopener">See it on the explorer</a>' : "") + '</span>' : "") + wait + '</span></li>';
  }).join("");
  trail = { since: P.since, states: P.steps.map((x) => x.state), ended: end, nowAt };
  const tag = end ? (bad ? (/^Refused/.test(P.result || "") ? "Refused" : "Not done") : "Done") : A + " is on it";
  const sealed = end && !bad && P.orderId, verify = sealed && S.trustLinks && S.trustLinks[P.orderId];
  setHTML("now", '<section class="card now' + (end ? " end" : "") + (bad ? " bad" : "") + '" aria-label="What ' + A + ' is doing"><div class="nowhead"><span class="tag">' + tag + '</span><span class="secs n">' + (end ? "took " : "") + secs + ' s</span></div>' +
    '<h2>' + esc(P.task) + '</h2>' + (P.via ? '<p class="asker">Asked by ' + esc(P.via) + ', through ' + A + '</p>' : "") + intentLine(P) + (P.said && !end ? '<p class="said"><b>' + A + '</b>' + esc(P.said) + '</p>' : "") + '<ol class="steps">' + (steps || (!end ? '<li class="now"><b aria-hidden="true"></b><span>Reading the signed merchant directory and your rules</span></li>' : "")) + '</ol>' +
    (end ? resHTML(P.result) + fixLine(P) + '<div class="go">' + fixButtons(P) + (sealed ? '<button class="btn ink" data-see="' + esc(P.orderId) + '">See the receipt</button>' : "") + (verify ? '<a class="btn" href="' + esc(verify) + '" target="_blank" rel="noopener">Verify publicly</a>' : "") + '<button class="btn" data-close="' + esc(P.since) + '">Close</button></div>' +
      (sealed ? nowStamp(justEnded) : "") : P.taskId === "ask" ? '<div class="go"><button class="btn" data-cancelask="1">Cancel this request</button></div>' : "") + '</section>');
  // The wait line keeps its place across re-renders: start it as far along as the step already is.
  document.querySelectorAll("#now [data-wait]").forEach((el) => { el.style.animationDuration = el.dataset.dur + "s"; el.style.animationDelay = -((Date.now() - nowAt[el.dataset.wait]) / 1000) + "s"; });
  const cur = P.steps.filter((x) => x.state === "now" || x.state === "you").map((x) => x.text)[0] || (end ? P.result : "");
  if ($("nowSay").textContent !== cur) $("nowSay").textContent = cur || "";
  if (showNow) {
    showNow = false;
    const el = document.querySelector(".card.now"), r = el && el.getBoundingClientRect();
    if (r && (r.top < 80 || r.top > innerHeight - 200)) el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  }
}
function renderApprovals() {
  // Keep a card steady while its wallet flow runs; redraw only when the set of questions changes.
  const ids = S.approvals.map((a) => a.id).join(",");
  if (ids === shownApprovals) return;
  shownApprovals = ids;
  const L = S.limits, A = AGENT();
  setHTML("approvals", S.approvals.map((a) => {
    const c = a.card || { kind: "payment", summary: a.text, reasons: [] };
    const wallet = a.kind === "wallet", idApp = wallet && window.signetWallet && window.signetWallet.idApp;
    const shop = esc(c.merchant || "the shop"), person = c.kind === "person";
    const stepOf = c.step ? "Step " + c.step.n + " of " + c.step.of + ": " : "";
    let tag, h2, body = "";
    if (person) {
      tag = stepOf + "confirm you are you";
      h2 = 'Confirm in the Concordium ID app that you approve paying <span class="tok n">' + esc(amt(c.amount)) + '</span> to <span class="tok shop">' + shop + '</span>.';
      body = '<p class="quote">Your wallet has approved this payment from your owner account. This payment also needs a second proof: the ID app on your phone shows that a verified person approved exactly this.</p>' +
        '<p class="fine">The ID app shares nothing about you: only that your identity is valid. It cannot approve a payment on its own.</p>';
    } else if (c.kind === "age") {
      tag = "Needs you: age check";
      h2 = esc(a.title) + ".";
      body = '<p>' + esc(c.summary) + '</p>';
    } else if (c.kind === "refund") {
      tag = "Needs you: a refund request";
      h2 = A + ' wants to ask <span class="tok shop">' + shop + '</span> for <span class="tok n">' + esc(amt(c.amount)) + '</span> back.';
      body = '<p class="quote">' + esc(what(c)) + '. ' + cap(sayAll(c.reasons)) + '.</p>';
    } else {
      const o = orderFor(c), ask = B(c.amount), rs = c.reasons.map((r) => String(r).split(":")[0]);
      const one = o && o.items && o.items.length === 1 ? o.items[0] : undefined;
      tag = (stepOf || "Needs you: ") + (TAG[rs[0]] || (c.reasons[0] ? say(c.reasons[0]) : "outside your rules"));
      h2 = A + ' wants to pay <span class="tok n">' + esc(amt(c.amount)) + '</span> to <span class="tok shop">' + shop + '</span> for <span class="tok">' + esc(items(o) || what(c)) + '</span>.';
      const m = o ? o.merchant : {};
      body += '<div class="shopline">' + (m.legalName ? '<span class="ver"><svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><path d="M10 1l2.4 1.8 3 .1.9 2.9 2.3 1.9-.9 2.9.9 2.9-2.3 1.9-.9 2.9-3 .1L10 19l-2.4-1.8-3-.1-.9-2.9L1.4 12.4l.9-2.9-.9-2.9 2.3-1.9.9-2.9 3-.1z"/><path d="M6.5 10.2l2.3 2.3 4.7-4.8" stroke="#fff" stroke-width="1.8" fill="none"/></svg>Verified business: ' + esc(m.legalName) + (m.legalCountry ? ", " + esc(m.legalCountry) : "") + '</span>' : m.verified ? '<span class="ver">Verified shop</span>' : "") +
        (m.domain ? '<span>' + esc(m.domain) + '</span>' : "") + (one && one.qty > 1 && one.unitPrice ? '<span class="n">' + num(one.unitPrice) + ' each</span>' : "") + '</div>';
      const rule = rs.includes("per_payment_limit_exceeded") ? "Your rule lets one payment be up to <b>" + num(L.perPayment) + "</b>; this one is <b>" + num(c.amount) + "</b>."
        : rs.includes("daily_limit_exceeded") ? "Your rule lets " + A + " spend <b>" + num(L.daily) + "</b> a day; with this it would be <b>" + num(netToday() + ask) + "</b>."
        : rs.includes("hard_limit_exceeded") ? "Your rule caps " + A + " at <b>" + num(L.hard) + "</b> in total; with this it would be <b>" + num(netAll() + ask) + "</b>."
        : "It is " + sayAll(c.reasons) + ".";
      // A big purchase (over twice the one-payment limit) asks the ID app too, though the mandate only says "over the limit".
      const big = c.step && !rs.some((r) => r === "daily_limit_exceeded" || r === "category_needs_consent" || r === "split_purchase_suspected") ? " It is more than twice that, so it is a big purchase: after your wallet, a verified person confirms in the ID app." : "";
      body += '<p class="quote">' + (a.asked ? "You asked " + A + " to <b>“" + esc(a.asked.label.charAt(0).toLowerCase() + a.asked.label.slice(1)) + "”</b> at " + hm(a.asked.at) + ". " : "") + rule + big + '</p>';
      const steps = (o ? [[m.verified, "Badge active"], [m.business || m.legalName, "Business proved"], [true, "Signed price"], [true, "Not blocked"]].filter((x) => x[0]).map((x) => '<li>' + x[1] + '</li>') : [])
        .concat(rs.map((r, i) => '<li class="x">' + (r === "per_payment_limit_exceeded" ? "Over " + num(L.perPayment) : r === "daily_limit_exceeded" ? "Over " + num(L.daily) + " today" : r === "hard_limit_exceeded" ? "Over " + num(L.hard) + " total" : r === "category_needs_consent" ? "You approve " + esc(String(c.reasons[i]).split(":")[1] || "this") : say(c.reasons[i])) + '</li>'));
      body += '<ol class="chain" aria-label="What ' + A + ' and ' + shop + ' checked">' + steps.join("") + '</ol>';
      body += '<dl class="facts"><div><dt>Today after this</dt><dd class="n">' + num(netToday() + ask) + ' <span>of ' + num(L.daily) + '</span></dd></div><div><dt>All time after this</dt><dd class="n">' + num(netAll() + ask) + ' <span>of ' + num(L.hard) + '</span></dd></div><div><dt>Once paid</dt><dd>Final <span>refunds via the shop</span></dd></div></dl>';
      body += '<p class="fine">You approve this amount, this shop and this order only. If anything changes, ' + A + ' asks you again.' + (c.step ? " After your wallet, the ID app confirms a verified person approves too." : "") + '</p>';
    }
    const word = person ? "Confirm" : c.kind === "age" ? "Prove it" : c.kind === "refund" ? "Approve the request" : "Approve " + num(c.amount);
    const btn = wallet ? word + " in Concordium Wallet" : word;
    // The person step goes to the ID app (the browser wallet stays as a fallback); every other card needs
    // the owner's account, which only the browser wallet proves (the ID app answers for no account).
    const main = person && idApp
      ? '<button class="btn blue" data-idapp="' + esc(a.id) + '">Confirm in the ID app</button><button class="btn" data-approve="' + esc(a.id) + '">Use my browser wallet</button>'
      : '<button class="btn blue" data-approve="' + esc(a.id) + '">' + btn + '</button>';
    // Each kind of question looks different (glyph, frame), so a familiar shape never stands in for reading it.
    const kind = person ? "person" : c.kind === "age" ? "age" : c.kind === "refund" ? "refund" : c.step || (c.reasons || []).some((r) => r === "daily_limit_exceeded" || String(r).startsWith("category_needs_consent") || r === "split_purchase_suspected") ? "strong" : "payment";
    return '<article class="card ask k-' + kind + '" data-id="' + esc(a.id) + '"><div class="askhead"><span class="glyph" aria-hidden="true">' + GLYPH[kind] + '</span><span class="tag"><span class="dot" aria-hidden="true"></span>' + tag + '</span></div><h2>' + h2 + '</h2>' + body +
      '<div class="go">' + main + '<button class="btn" data-decline="' + esc(a.id) + '">Decline</button>' +
      (a.expiresAt ? '<span class="timer"><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="10" cy="11" r="7"/><path d="M10 7v4l2.5 1.5M8 2h4"/></svg>No answer by ' + hm(a.expiresAt) + ' means no</span>' : "") + '</div>' +
      '<div class="idapp" data-qr="' + esc(a.id) + '" hidden></div>' +
      '<p class="small" data-status="' + esc(a.id) + '">' + (wallet ? (person ? "Scan a code with the Concordium ID app on your phone, then confirm there." : "Your wallet proves this from your verified identity with zero knowledge. Nothing about you is revealed.") : "Offline demo: the mock wallet makes the proof when you approve.") + '</p>' +
      '<details class="exact"><summary>Exact text you approve</summary><p>' + esc(a.text) + '</p></details></article>';
  }).join(""));
  // A new question: bring it into view (the owner is often scrolled down at the task buttons) and pulse it twice.
  const fresh = S.approvals.find((x) => !seenAsks.has(x.id));
  S.approvals.forEach((x) => seenAsks.add(x.id));
  const el = fresh && document.querySelector('.card.ask[data-id="' + CSS.escape(fresh.id) + '"]');
  if (el) {
    // Show the card from its top, but never leave its buttons under the floating "Ask" bar on a short screen.
    // Show from the live progress card above it when everything fits, else from the card, else its buttons.
    const r = el.getBoundingClientRect(), go = el.querySelector(".go"), bar = innerHeight - 110, now = document.querySelector(".card.now");
    const gb = go ? go.getBoundingClientRect().bottom : r.top, nt = now ? now.getBoundingClientRect().top : r.top;
    const dy = gb - (nt - 88) <= bar ? nt - 88 : gb - (r.top - 88) <= bar ? r.top - 88 : gb - bar;
    if (r.top < 80 || gb > bar || nt < 80) scrollTo({ top: scrollY + dy, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    el.classList.add("arrive");
  }
}

/** The agent's own account: what it can actually pay with, and a plain warning before it runs dry. */
function purse() {
  const W = S.wallet, L = S.limits, A = AGENT();
  if (!W) return "";
  if (W.unreadable) return '<section class="purse"><h4>' + A + "'s wallet</h4>" + '<p class="pnote">Its balance could not be read from Concordium just now.</p></section>';
  const bal = B(W.balance), left = B(L.daily) - netToday(), per = B(L.perPayment);
  const low = bal < per, can = bal < left ? bal : left > 0n ? left : 0n;
  const note = S.credentialState === "revoked" ? A + " is stopped: it cannot spend anything until you resume it."
    : bal === 0n ? A + " has nothing to pay with. Send " + esc(W.asset) + " to its wallet to keep shopping."
    : low ? "Low: " + num(W.balance) + " left, enough for small orders. Anything over " + num(W.balance) + " needs a top-up first (your one-payment limit is " + num(L.perPayment) + ")."
    : A + " can spend up to " + num(can.toString()) + " more today.";
  return '<section class="purse' + (low ? " low" : "") + '"><h4>' + A + "'s wallet</h4>" +
    '<p class="pbal"><b class="n">' + num(W.balance) + '</b> ' + esc(W.asset) + '</p><p class="pnote">' + note + '</p>' +
    '<p class="paddr"><span class="mono">' + short(W.address) + '</span><button class="ghost sm" data-copy="' + esc(W.address) + '">Copy address</button>' +
    (low && S.topUpUrl ? '<a href="' + esc(S.topUpUrl) + '" target="_blank" rel="noopener">Get ' + esc(W.asset) + '</a>' : "") + '</p></section>';
}

/**
 * An ask the owner always says yes to is noise: after 3 or more approvals of the same rule in 7 days and no
 * decline, the rule says so, and suggests raising it next time the owner signs (asks should stay rare).
 */
function habit(reason) {
  const week = Date.now() - 7 * 864e5;
  const asks = (S.orders || []).filter((o) => o.approval && Date.parse(o.at) > week && (o.approval.reasons || []).includes(reason) && o.approval.approved !== undefined);
  const yes = asks.filter((o) => o.approval.approved).length;
  if (yes < 3 || yes !== asks.length) return "";
  return '<p class="habit">You approved all ' + yes + " requests over this limit in the last 7 days. If these are normal, raise the limit the next time you sign your rules. Then " + AGENT() + " asks you only about unusual purchases.</p>";
}

function rules() {
  const L = S.limits, A = AGENT(), when = (iso) => new Date(iso).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
  const bar = (part, whole, word) => '<div class="mini"><div class="thin"><i class="a" style="width:' + pct(part, whole) + '%"></i></div><span class="n">' + word + '</span></div>';
  const li = [
    '<li>Spend up to <b class="n">' + num(L.perPayment) + '</b> in one payment' + bar(B(S.today.largest), B(L.perPayment), B(S.today.largest) ? "largest today " + num(S.today.largest) : "none today") + habit("per_payment_limit_exceeded") + '</li>',
    '<li>Spend up to <b class="n">' + num(L.daily) + '</b> a day' + bar(netToday(), B(L.daily), num(netToday()) + " today") + habit("daily_limit_exceeded") + '</li>',
    '<li>Spend up to <b class="n">' + num(L.hard) + '</b> in total' + bar(netAll(), B(L.hard), num(netAll()) + " paid so far") + '</li>',
    L.perHour ? '<li>Up to <b>' + L.perHour + '</b> payments an hour</li>' : "",
    L.splitWindowMinutes ? '<li>Split purchases added up over <b>' + L.splitWindowMinutes + ' minutes</b></li>' : "",
    ...(L.approvals ? L.approvals.tiers.map((t) => '<li>Over <b class="n">' + num(t.above) + '</b>: ' + t.required + ' of ' + L.approvals.approvers + ' directors approve</li>') : []),
    L.blocked.length ? '<li>Never buy <b>' + esc(L.blocked.join(", ")) + '</b></li>' : "",
    L.askFirst.length ? '<li>Ask you before <b>' + esc(L.askFirst.join(", ")) + '</b></li>' : "",
    '<li>Pay <b>' + (L.verifiedBusinessesOnly ? "verified businesses" : "verified shops") + '</b> only</li>',
  ].join("");
  return purse() + '<h3>Your rules for ' + A + '</h3><p class="lede">What ' + A + ' may do without asking you, in ' + esc(L.asset) + '</p><ul class="clauses">' + li + '</ul>' +
    '<div class="sig"><svg viewBox="0 0 40 40" aria-hidden="true"><circle cx="20" cy="20" r="18" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="20" cy="20" r="11" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="20" cy="20" r="3.5" fill="currentColor"/></svg>' +
    '<div><b>Signed by you on Concordium</b><span>' + (L.validFrom ? when(L.validFrom) + ", valid" : "Valid") + ' until ' + when(L.validUntil) + '</span><span class="mono">' + short(S.mandateHash) + '</span></div></div>' +
    '<p class="enf"><b>Not just ' + A + "'s word.</b> Every shop checks these rules and " + A + "'s spending on chain before it takes payment.</p>";
}

const BADGE = { paid: ["g", "✓"], refunded: ["n", "↩"], refused: ["r", "✕"], declined: ["r", "✕"], waiting: ["a", "!"], not_completed: ["q", "–"] };
function event(o) {
  const A = AGENT(), shop = esc(o.merchant.brand || "an unlisted shop"), thing = esc(items(o)) || (o.categories.length ? esc(o.categories.join(", ")) : "an order");
  const by = o.by ? esc(o.by) : o.delegated ? "a sub-agent" : "";
  let head, sub, money = '<span class="amt n">' + num(o.total) + '</span>';
  if (o.status === "paid") { head = (by ? by.charAt(0).toUpperCase() + by.slice(1) + " bought " : "Bought ") + thing; sub = shop + (o.approval && o.approval.approved ? ", you approved it" : ", within your rules") + (o.hold ? (o.hold.captured === undefined ? ", held until delivery" : ", paid for what arrived") : ""); }
  else if (o.status === "refunded") { head = "Refunded: " + thing; sub = shop + " paid back " + esc(amt(o.refund && o.refund.amount)); money = '<span class="amt n">+' + num(o.refund && o.refund.amount) + '</span>'; }
  else if (o.status === "refused") { head = "Refused to buy " + thing; sub = cap(sayAll(o.reasons)); money = '<span class="amt zero n">0.00</span>'; }
  else if (o.status === "declined" && o.approval && o.approval.method === "timeout") { head = "You did not answer about " + thing; sub = shop + ", so " + AGENT() + " did not buy it"; money = '<span class="amt zero n">0.00</span>'; }
  else if (o.unconfirmed) { head = "Not confirmed: " + thing; sub = shop + " did not confirm the payment. It may have been paid; check Concordium before buying again"; }
  else if (o.status === "declined") { head = "You declined " + thing; sub = shop + (o.approval ? ", " + sayAll(o.approval.reasons) : ""); money = '<span class="amt zero n">0.00</span>'; }
  else if (o.status === "waiting") { head = o.approval && o.approval.approved === undefined ? "Asked you about " + thing : "Buying " + thing + "…"; sub = shop; }
  else { head = "Not completed: " + thing; sub = shop + ", stopped before paying"; money = '<span class="amt zero n">0.00</span>'; }
  if (o.askedBy) sub += ". Asked by " + esc(o.askedBy);
  const [k, sym] = BADGE[o.status] || BADGE.waiting;
  return '<span class="b ' + k + '" aria-hidden="true">' + sym + '</span><p><b>' + head + '</b><span>' + sub + '</span></p>' + money;
}
function slip(o) {
  const A = AGENT(), L = S.limits, m = o.merchant, shop = esc(m.brand || "the shop"), rows = [];
  const row = (cls, k, v, link) => rows.push('<li class="' + cls + '"><b>' + k + '</b><span>' + v + '</span>' + (link || "<i></i>") + '</li>');
  if (o.approval) row(o.approval.approved === false ? "x" : o.approval.approved ? "" : "i", "Your rule", o.approval.approved === undefined ? "Waiting for you: " + sayAll(o.approval.reasons) : (o.approval.approved ? "You approved it" + (o.approval.method && /wallet/.test(o.approval.method) ? " in your Concordium wallet" : "") + (o.approval.verifiedPerson ? ", and confirmed it was you in the ID app" : "") : "Not approved") + ", because it was " + sayAll(o.approval.reasons) + (o.approval.approvers ? "; " + o.approval.approvers + " directors approved" : ""));
  else if (o.status === "refused") row("x", "Your rule", "Refused: " + sayAll(o.reasons));
  else row("", "Your rule", "Within " + esc(num(L.perPayment)) + " a payment and " + esc(num(L.daily)) + " a day");
  const checks = [m.verified ? "badge active" : m.badge ? "badge not verified" : "", m.legalName ? "business proved (" + esc(m.legalName) + (m.legalCountry ? ", " + esc(m.legalCountry) : "") + ")" : m.business ? "business identity" : "", m.domain ? esc(m.domain) : ""].filter(Boolean);
  if (checks.length) row(m.verified ? "" : "x", "Shop", checks.join(", ").replace(/^./, (x) => x.toUpperCase()), S.trustLinks && S.trustLinks[o.orderId] ? '<a href="' + esc(S.trustLinks[o.orderId]) + '" target="_blank" rel="noopener">Trust card</a>' : "");
  if (m.track) row(m.track.arbiterForBuyer ? "i" : "", "Record", m.track.ordersPaid + " order" + (m.track.ordersPaid === 1 ? "" : "s") + ", " + m.track.complaints + " complaint" + (m.track.complaints === 1 ? "" : "s") + ", " + m.track.arbiterForBuyer + " lost to the arbiter" + (m.track.witnessed ? ", witnessed" : ""));
  if (o.items && o.items.length) row("", "Price", o.items.map((l) => l.qty + " × " + esc(l.name) + (l.unitPrice ? " at " + num(l.unitPrice) : "")).join(", ") + (o.negotiatedFrom ? "; " + A + " bargained from " + num(o.negotiatedFrom) + " to " + num(o.total) : ""));
  else if (o.negotiatedFrom) row("", "Price", A + " bargained from " + num(o.negotiatedFrom) + " to " + num(o.total));
  if (o.bond) row(o.bond.ok === false ? "x" : o.bond.ok ? "" : "i", "Bond", o.bond.ok ? "Refund bonded on chain" : o.bond.ok === false ? "Promised, but " + o.bond.issues.map(say).join(", ") : "Refund bond promised");
  if (o.hold) {
    const H = o.hold, fail = (H.failed || []).map((f) => { const p = f.split(":"); return p[0] === "missing" ? p[2] + " × " + p[1] + " missing" : f; }).join(", ");
    row(H.refused ? "x" : "", "Hold", H.captured === undefined ? (H.refused ? "Did not check out: " + H.refused.map(say).join(", ") + ". Nothing captured" : esc(amt(H.held)) + " held in a lock until the signed delivery note arrives")
      : (H.metered ? "Paid per use: " + num(H.captured) + " used" : num(H.captured) + " captured for what arrived" + (fail ? " (" + esc(fail) + ")" : "")) + (H.released && H.released !== "0" ? ", " + num(H.released) + " back to you" : ""), txLink(H.captureTx));
  }
  if (o.paymentTx) row("", "Payment", esc(amt(o.total)) + " to " + shop + ", tagged with this order", txLink(o.paymentTx));
  if (o.refund) row("", "Refund", (o.refund.failed && o.refund.failed.length ? esc(o.refund.failed.map((f) => { const p = f.split(":"); return p[0] === "missing" ? p[2] + " × " + p[1] + " missing" : f; }).join(", ")) + ". " : "") + (o.refund.tx ? esc(amt(o.refund.amount)) + " refunded" : "Refund of " + esc(amt(o.refund.amount)) + " requested"), txLink(o.refund.tx));
  if (o.askedBy && !o.by) row("i", "Asked by", esc(o.askedBy) + ", an app you connected. " + A + " checked your rules and paid");
  if (o.by || o.delegated) row("i", "Bought by", o.by ? esc(o.by) + ", under its own rules" : "a sub-agent, " + o.delegated + " link" + (o.delegated === 1 ? "" : "s") + " below " + A);
  const id = encodeURIComponent(o.orderId);
  const stamp = o.receipt ? '<svg class="stamp" viewBox="0 0 120 120" aria-hidden="true"><defs><path id="ring-' + esc(o.orderId) + '" d="M60 60m-44 0a44 44 0 1 1 88 0a44 44 0 1 1-88 0"/></defs><circle cx="60" cy="60" r="56" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="60" cy="60" r="33" fill="none" stroke="currentColor" stroke-width="1.5"/><text font-family="Instrument Sans" font-size="10.5" font-weight="700" fill="currentColor" letter-spacing="1.2"><textPath href="#ring-' + esc(o.orderId) + '">signed receipt · anyone can check it ·</textPath></text><path d="M47 61l9 9 17-18" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>' : "";
  return '<div class="slip">' + stamp + '<h4>' + (o.receipt ? "Receipt" : "Details") + '</h4><p class="sub">Order <span class="mono">' + esc(o.orderId) + '</span>' + (o.receipt ? ", signed by " + shop : "") + '</p><ol>' + rows.join("") + '</ol>' +
    '<div class="acts">' + (S.trustLinks && S.trustLinks[o.orderId] ? '<a class="pri" href="' + esc(S.trustLinks[o.orderId]) + '" target="_blank" rel="noopener">Verify publicly</a>' : "") +
    '<a href="/evidence/' + id + '" target="_blank" rel="noopener" title="EU AI Act Art. 12, 14, 26">Evidence pack</a><a href="/dispute/' + id + '" download title="Signed JSON, for an issuer or arbiter">Dispute file</a></div></div>';
}

const open = new Set();
let firstOpen = true, days = 3;
function journal() {
  const dayKey = (iso) => new Date(iso).toDateString();
  const today = new Date().toDateString(), yest = new Date(Date.now() - 864e5).toDateString();
  const rows = S.orders.map((o) => [o.at, o.orderId, '<li><details data-o="' + esc(o.orderId) + '"' + (open.has(o.orderId) ? " open" : "") + '><summary class="ev"><time>' + hm(o.at) + '</time>' + event(o) + '</summary>' + slip(o) + '</details></li>'])
    .concat(S.standalone.map((r) => [r.at, "", '<li class="ev"><time>' + hm(r.at) + '</time><span class="b r" aria-hidden="true">✕</span><p><b>Refused before shopping</b><span>' + cap(sayAll(r.reasons)) + '</span></p><span class="amt zero n">0.00</span></li>']))
    .sort((a, b) => (a[0] < b[0] ? 1 : -1));
  if (firstOpen) { const p = S.orders.find((o) => o.status === "paid" || o.status === "refunded"); if (p) { open.add(p.orderId); firstOpen = false; return journal(); } }
  const groups = [];
  for (const r of rows) { const k = dayKey(r[0]); if (!groups.length || groups[groups.length - 1][0] !== k) groups.push([k, []]); groups[groups.length - 1][1].push(r[2]); }
  $("moreBtn").hidden = groups.length <= days;
  if (!groups.length) return '<p class="empty">Nothing yet. Press Ask ' + AGENT() + ' (bottom right, or the / key) and every step shows up here.</p>';
  return groups.slice(0, days).map(([k, li]) => '<p class="when">' + (k === today ? "Today" : k === yest ? "Yesterday" : new Date(k).toLocaleDateString([], { day: "numeric", month: "long" })) + '</p><ol class="log">' + li.join("") + '</ol>').join("");
}

function render() {
  const A = AGENT(), c = S.credentialState, stopped = c === "revoked", K = S.agentKey;
  const [t, l] = hero();
  $("title").innerHTML = t; setHTML("lead", l);
  $("dot").className = "dot " + (stopped ? "halt" : S.approvals.length ? "wait" : S.busy ? "work" : "");
  const canAct = S.canStop || S.walletStop;
  $("stopBtn").hidden = !canAct || stopped || c === "none" || c === "expired";
  $("resumeBtn").hidden = !canAct || !stopped;
  if (!confirming) $("stopbox").hidden = true;
  $("stopText").textContent = "Revokes " + S.agentName + "'s rules on Concordium. Every shop checks them before taking payment, so " + S.agentName + " is refused from the next block, wherever it shops. You can resume later." + (S.walletStop ? " You sign this in your wallet." : "");
  setHTML("keySt", !K ? "" : K.holder === "file" ? '<span class="t">Key in a file on this machine</span>'
    : K.state === "locked" ? '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="9" width="12" height="8" rx="2"/><path d="M7 9V6a3 3 0 0 1 6 0"/></svg><span class="t">' + A + "'s key is locked</span>"
    : K.state === "unlocked" ? '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="4" y="9" width="12" height="8" rx="2"/><path d="M7 9V6a3 3 0 0 1 6 0"/></svg><span class="t">' + A + "'s key is unlocked</span>" : '<span class="t">Key status unknown</span>');
  $("keySt").className = "keyst" + (K && K.holder !== "file" && K.state === "locked" ? " bad" : "");
  setHTML("ribbon", ribbon());
  renderHealth();
  renderNow();
  renderApprovals();
  const AL = S.alert;
  setHTML("alert", AL && !stopped ? '<article class="card alarm"><span class="tag red">Check on ' + A + '</span><h2>' + AL.refused + ' of ' + AL.attempts + ' purchase' + (AL.attempts === 1 ? "" : "s") + ' refused in the last ' + (AL.windowMinutes >= 60 && AL.windowMinutes % 60 === 0 ? (AL.windowMinutes === 60 ? "hour" : AL.windowMinutes / 60 + " hours") : AL.windowMinutes + " minutes") + '.</h2>' +
    '<p>Mostly ' + AL.reasons.map((r) => say(r.reason) + (r.count > 1 ? " (" + r.count + "×)" : "")).join(", ") + '. Shops refused each one, so no money moved. But this many refusals can mean ' + A + ' is being steered by a hidden instruction, a copycat shop or a fake price, or that its setup is wrong.</p>' +
    '<p class="small">You can stop it everywhere now and resume later. The EU AI Act asks whoever deploys an AI system to suspend it when they have reason to think it is a risk (Art. 26(5)).</p>' +
    (canAct && c !== "none" ? '<div class="go"><button class="btn red" id="alertStop">Review and stop ' + A + '</button></div>' : c === "none" ? '<p class="small">These rules have no Stop switch. Sign new rules with a credential registry to be able to stop ' + A + ' from here.</p>' : "") + '</article>' : "");
  if ($("alertStop")) $("alertStop").onclick = () => { window.scrollTo({ top: 0, behavior: "smooth" }); if (!confirming) $("stopBtn").click(); };
  setHTML("keybox", K && K.holder !== "file" && K.state === "locked" ? '<article class="card ask"><span class="tag"><span class="dot" aria-hidden="true"></span>Needs you: unlock the key</span><h2>' + A + ' can’t pay until a person unlocks its key.</h2><p>Run this in a terminal on the machine where ' + A + ' runs. The password goes to Concordium’s signer, not to this page.</p><code class="cmd">' + esc(K.unlockCommand || "ccd-config-manager service signer unlock --instance <id>") + '</code></article>' : "");
  setHTML("orders", journal());
  setHTML("rules", rules());
  renderCrew();
  $("cmd").hidden = !S.tasks.length;
  setHTML("tasks", taskList());
  $("askForm").hidden = !S.canAsk;
  if (!$("bench").dataset.init) { $("bench").dataset.init = "1"; $("bench").open = !S.canAsk; }
  const P = S.progress, cur = P && !P.ended && P.steps.filter((x) => x.state === "now" || x.state === "you")[0];
  $("cmd").classList.toggle("busy", Boolean(S.busy)); $("cmd").classList.toggle("you", Boolean(cur && cur.state === "you"));
  const pill = S.busy ? (cur ? cur.text.replace(/\\s*\\((?:about )?\\d+(?: to \\d+)? seconds\\)$/, "") : S.agentName + " is working on it") + "…" : "Ask " + S.agentName;
  if ($("feed").textContent !== pill) $("feed").textContent = pill;
  setHTML("foot", "Read from " + A + "'s own log: " + S.ledger.entries + (S.ledger.entries === 1 ? " entry" : " entries") + ", head <span class=\\"mono\\">" + short(S.ledger.head || "") + "</span>. " + esc(S.network) + ". No personal data is shown or stored here.");
}

let confirming = false;
// One state load at a time; a nudge during a load asks for one more after it, so the newest state always wins.
let loading = false, again = false;
async function load() {
  if (loading) { again = true; return; }
  loading = true;
  try {
    const r = await fetch("/api/state");
    if (r.status === 401) return locked();
    S = await r.json(); render();
  } catch (e) { $("msg").textContent = "Could not load: " + e.message; }
  finally { loading = false; if (again) { again = false; load(); } }
}
// Live push: the server nudges when something changed; the page reloads at once (polling stays as a slow fallback).
let live = false, es, soon;
function listen() {
  if (es || !window.EventSource) return;
  es = new EventSource("/api/events");
  es.onopen = () => { if (!live) { live = true; clearInterval(timer); timer = undefined; schedule(); } };
  es.addEventListener("change", () => { clearTimeout(soon); soon = setTimeout(() => { if (!confirming && TOKEN !== null) load(); }, 120); });
  es.onerror = () => { if (live) { live = false; clearInterval(timer); timer = undefined; schedule(); } };
}
/** The fallback poll: every 2 s without a live stream, every 10 s with one (in case a nudge is lost). */
function schedule() { if (!timer) timer = setInterval(() => { if (!confirming && TOKEN !== null) load(); }, live ? 10000 : 2000); }
// The live card's timer ticks every second without asking the server.
setInterval(() => { const P = S && S.progress, el = document.querySelector(".card.now:not(.end) .secs"); if (P && !P.ended && el) el.textContent = Math.max(0, Math.round((Date.now() - Date.parse(P.since)) / 1000)) + " s"; }, 1000);
// Signed out: the seal. Drawn from the fingerprint of the signed rules; the checks are read from chain by the
// server (GET /api/seal) and a check that could not be read is shown as unread, never as passed.
const SV = { hash: "", timer: undefined, key: "", cls: ["", "", ""], gen: 0, playing: false };
function svRosettes(hash) {
  // Guilloché: fine curves a small phase step apart weave into three bands; frequencies and phases come from the hash.
  const nib = hash.split("").map((h) => parseInt(h, 16)), C = 240, out = [];
  [[121, 7, 12], [152, 8, 14], [180, 5, 10]].forEach(([base, amp, lines], b) => {
    const n1 = 18 + (nib[b * 6] % 10) * 2, n2 = 5 + nib[b * 6 + 1] % 6, p1 = nib[b * 6 + 2] / 16 * Math.PI * 2, p2 = nib[b * 6 + 3] / 16 * Math.PI * 2;
    for (let s = 0; s < lines; s++) {
      const ph = (s / lines) * (Math.PI * 2 / n1) * 2.2;
      let d = "";
      for (let i = 0; i <= 900; i++) {
        const th = (i / 900) * Math.PI * 2;
        const r = base + amp * Math.sin(n1 * th + p1 + ph * n1) * (0.75 + 0.25 * Math.sin(n2 * th + p2)) + (s - lines / 2) * 0.25;
        d += (i ? "L" : "M") + (C + r * Math.cos(th)).toFixed(2) + " " + (C + r * Math.sin(th)).toFixed(2);
      }
      out.push('<path class="sv-wave" d="' + d + 'Z"/>');
    }
  });
  return out.join("");
}
const SV_YS = [100, 240, 380], SV_ANG = [-38, 0, 38];
// Narrow screens stack the checks under the seal, so the drawing is cropped to the seal alone.
const SV_NARROW = matchMedia("(max-width: 1000px)"), svBox = () => (SV_NARROW.matches ? "-6 -6 492 492" : "0 0 860 480");
SV_NARROW.addEventListener("change", () => { const v = document.querySelector("#svCanvas > svg"); if (v) v.setAttribute("viewBox", svBox()); });
function svDraw(hash, name) {
  const C = 240, RT = 214, len = Math.PI * RT - 24;
  const top = hash.slice(0, 32).match(/.{4}/g).join("  "), bottom = hash.slice(32).match(/.{4}/g).join("  ");
  const leads = SV_YS.map((y, i) => {
    const a = SV_ANG[i] * Math.PI / 180, x0 = C + 237 * Math.cos(a), y0 = C + 237 * Math.sin(a), x1 = C + 252 * Math.cos(a), y1 = C + 252 * Math.sin(a);
    const L = Math.hypot(x1 - x0, y1 - y0) + Math.hypot(520 - x1, y - y1);
    return '<path class="sv-ll" id="svL' + i + '" style="--len:' + L.toFixed(0) + '" d="M ' + x0.toFixed(1) + " " + y0.toFixed(1) + " L " + x1.toFixed(1) + " " + y1.toFixed(1) + " L 520 " + y + '"/><circle class="sv-kn" id="svK' + i + '" cx="' + x0.toFixed(1) + '" cy="' + y0.toFixed(1) + '" r="4.5"/>';
  }).join("");
  $("svCanvas").innerHTML = '<svg viewBox="' + svBox() + '" aria-hidden="true"><defs>' +
    '<path id="svT" d="M ' + (C - RT) + " " + C + " A " + RT + " " + RT + " 0 0 1 " + (C + RT) + " " + C + '"/>' +
    '<path id="svB" d="M ' + (C - RT - 10) + " " + C + " A " + (RT + 10) + " " + (RT + 10) + " 0 0 0 " + (C + RT + 10) + " " + C + '"/>' +
    '<radialGradient id="svP" cx="45%" cy="40%" r="65%"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#F4F5F9"/></radialGradient>' +
    '<filter id="svIn" x="-20%" y="-20%" width="140%" height="140%"><feOffset dy="2"/><feGaussianBlur stdDeviation="2.2" result="b"/><feComposite in="SourceGraphic" in2="b" operator="arithmetic" k2="-1" k3="1" result="i"/><feFlood flood-color="#0F1A33" flood-opacity=".22"/><feComposite in2="i" operator="in"/><feComposite in2="SourceGraphic" operator="over"/></filter>' +
    '<filter id="svUp" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="26" stdDeviation="22" flood-color="#0F1A33" flood-opacity=".12"/><feDropShadow dx="0" dy="2" stdDeviation="1.5" flood-color="#0F1A33" flood-opacity=".10"/></filter></defs>' +
    '<g class="sv-seal" id="svSeal"><circle cx="240" cy="240" r="236" fill="url(#svP)" filter="url(#svUp)"/><circle class="sv-rim" cx="240" cy="240" r="228"/><circle class="sv-rim" cx="240" cy="240" r="196"/>' +
    '<text class="sv-hex"><textPath href="#svT" startOffset="50%" text-anchor="middle" textLength="' + len.toFixed(0) + '" lengthAdjust="spacing">' + top + "</textPath></text>" +
    '<text class="sv-hex"><textPath href="#svB" startOffset="50%" text-anchor="middle" textLength="' + len.toFixed(0) + '" lengthAdjust="spacing">' + bottom + "</textPath></text>" +
    svRosettes(hash) +
    '<circle cx="240" cy="240" r="92" fill="#ECEEF3" filter="url(#svIn)"/><circle class="sv-rim2" cx="240" cy="240" r="84"/>' +
    '<text class="sv-m" x="240" y="262" text-anchor="middle">' + esc(name.slice(0, 1).toUpperCase()) + '</text><text class="sv-name" x="240" y="292" text-anchor="middle">' + esc(name) + "</text></g>" + leads + "</svg>" +
    [0, 1, 2].map((i) => '<div class="sv-call" id="svC' + i + '" style="top:' + (SV_YS[i] / 480 * 100).toFixed(2) + '%"></div>').join("") +
    '<p class="sv-cap">Drawn from the fingerprint of the rules you signed, <span class="mono">' + hash.slice(0, 6) + "…" + hash.slice(-4) + "</span>. New rules make a new seal.</p>";
}
const svAgo = (t) => { const m = Math.round((Date.now() - Date.parse(t)) / 60e3); return m < 1 ? "just now" : m === 1 ? "1 minute ago" : m < 60 ? m + " minutes ago" : m < 120 ? "1 hour ago" : m < 2880 ? Math.round(m / 60) + " hours ago" : Math.round(m / 1440) + " days ago"; };
const SV_OUT = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M6 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V10M9 2h5v5M14 2 7.5 8.5"/></svg>';
/** The three checks, each ok / bad / unread (null), in plain words. */
function svChecks(d) {
  const N = d.agentName;
  const stop = d.stop === "active" ? true : d.stop === "unverifiable" ? null : false;
  return [
    { ok: d.badgeActive, t: d.badgeActive === true ? N + "’s badge is active" : d.badgeActive === false ? N + "’s badge is not active" : "Could not read " + N + "’s badge", c: "Agent Registry (CIS-8004)", href: d.links.badge },
    { ok: stop, t: { active: "Your Stop switch is not pressed", revoked: "Your Stop switch is pressed", expired: "Your rules have expired", unverifiable: "Could not read your Stop switch" }[d.stop] || "Your Stop switch is not set up", c: "A CIS-4 credential you control", href: d.links.stop },
    { ok: d.rulesMatch, t: d.rulesMatch === true ? N + " carries your signed rules" : d.rulesMatch === false ? N + "’s badge carries other rules" : "Could not read " + N + "’s rules", c: "Its badge holds this fingerprint", href: d.links.badge },
  ];
}
function svState(d, checks) {
  if (d.stop === "revoked") return "stopped";
  if (checks.some((c) => c.ok === false)) return "trouble";
  if (d.key === "locked") return "locked";
  return checks.every((c) => c.ok === true) ? "ready" : "unread";
}
const SV_COPY = {
  ready: ["Ready to buy", (N) => N + " works for you.", "Anyone can check that on Concordium. Only you can see inside: what it spent, your rules, and anything waiting for you."],
  stopped: ["Stopped", (N) => N + " is stopped.", "Every shop reads your Stop switch before it accepts a payment, so no one can pay with it. Sign in to resume it or see what it did."],
  trouble: ["Can’t pay", (N) => N + " can’t pay right now.", "A check below failed, so shops will refuse its payments. Sign in to see what happened."],
  locked: ["Key locked", (N) => N + " is waiting for its key.", "Its payment key is locked on the server, so it cannot pay until the person who runs it unlocks it. Your rules still hold."],
  unread: ["Not confirmed", (N) => N + " works for you.", "Some checks could not be read from Concordium just now, so they are not shown as passed. Only you can see inside: what it spent, your rules, and anything waiting for you."],
};
function svRender(d, animate) {
  const checks = svChecks(d), st = svState(d, checks), copy = SV_COPY[st], N = d.agentName;
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  $("signin").dataset.s = st;
  $("svH").textContent = copy[1](N); $("svLead").textContent = copy[2];
  $("dot").className = "dot " + (st === "ready" ? "work" : st === "locked" || st === "unread" ? "wait" : "halt");
  $("sst").textContent = copy[0]; $("sst").className = "sst " + st;
  $("svFine").innerHTML = "A one-time signature from <span class='mono'>" + esc(d.owner.slice(0, 4) + "…" + d.owner.slice(-4)) + "</span>, the account that signed " + esc(N) + "’s rules. No money moves.";
  const live = st === "stopped" ? "<b>Stopped</b> on Concordium; shops refuse its payments" : st === "locked" ? "<b>Can’t pay</b> until its key is unlocked" : st === "ready" && d.lastPaid ? "Last paid on Concordium <b>" + svAgo(d.lastPaid) + "</b>" : "";
  $("svLive").hidden = !live; $("svLiveT").innerHTML = live;
  if (animate || d.mandateHash !== SV.hash) { svDraw(d.mandateHash, N); SV.hash = d.mandateHash; animate = true; }
  SV.cls = checks.map((c) => (c.ok === true ? "ok" : c.ok === false ? "bad" : ""));
  checks.forEach((c, i) => {
    const el = $("svC" + i);
    const inner = '<span class="t">' + esc(c.t) + '</span><span class="c">' + esc(c.c) + "</span>" + (c.href ? SV_OUT : "");
    const a = c.href ? document.createElement("a") : document.createElement("div");
    if (c.href) { a.href = c.href; a.target = "_blank"; a.rel = "noopener noreferrer"; a.setAttribute("aria-label", c.t + ": open on the Concordium explorer"); }
    a.id = el.id; a.style.top = el.style.top; a.className = "sv-call"; a.innerHTML = inner; el.replaceWith(a);
  });
  if (animate && !reduce) svPlay(); else svLand(-1);
}
/** Land check i (all when i < 0) on its leader line, or lift it off. */
function svLand(i, off) {
  [0, 1, 2].filter((k) => i < 0 || k === i).forEach((k) => {
    const cls = off ? "" : " on " + SV.cls[k];
    $("svL" + k).setAttribute("class", "sv-ll" + cls); $("svK" + k).setAttribute("class", "sv-kn" + (off ? "" : " " + SV.cls[k])); $("svC" + k).className = "sv-call" + cls;
  });
}
// The seal's loop: 1. the engraving draws in, 2. each check lands on its leader line, 3. the seal stamps;
// it holds, then the lines lift and it plays again. A newer play cancels the older one's timers.
function svPlay() {
  const gen = ++SV.gen, at = (ms, f) => setTimeout(() => gen === SV.gen && !$("signin").hidden && f(), ms);
  SV.playing = true;
  const waves = [...document.querySelectorAll(".sv-wave")];
  waves.forEach((p, i) => {
    const n = p.getTotalLength(); p.style.transition = "none"; p.style.strokeDasharray = n; p.style.strokeDashoffset = n; p.getBoundingClientRect();
    at(40 + i * 22, () => { p.style.transition = "stroke-dashoffset 1.1s cubic-bezier(.45,.05,.3,1), stroke .4s"; p.style.strokeDashoffset = 0; });
  });
  svLand(-1, true);
  [0, 1, 2].forEach((i) => at(1100 + i * 380, () => svLand(i)));
  const g = $("svSeal"); if (g) g.classList.remove("sv-stamped");
  at(2360, () => { const g = $("svSeal"); if (g) (g.getBoundingClientRect(), g.classList.add("sv-stamped")); });
  // Hold, then lift: checks come off last-first, the engraving unwinds, and it plays again.
  [2, 1, 0].forEach((i, k) => at(7400 + k * 120, () => svLand(i, true)));
  at(7700, () => waves.forEach((p, i) => { p.style.transition = "stroke-dashoffset .8s cubic-bezier(.55,0,.75,.2)"; p.style.strokeDashoffset = p.getTotalLength(); }));
  at(8900, svPlay);
}
async function svLoad(first) {
  const d = await fetch("/api/seal").then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
  if (!$("signin").hidden && TOKEN === null) {
    if (!d) { if (first) { $("svLead").textContent = "Could not read Concordium just now. You can still sign in."; $("sst").textContent = ""; } return; }
    const key = JSON.stringify([d.mandateHash, d.badgeActive, d.rulesMatch, d.stop, d.key, d.lastPaid]);
    if (first || key !== SV.key) svRender(d, first);
    SV.key = key;
  }
}
// Public page: nothing private is shown until the owner signs in with their wallet.
let timer;
function locked() {
  TOKEN = null; S = undefined; clearInterval(timer); timer = undefined;
  if (es) { es.close(); es = undefined; live = false; }
  document.querySelector("main").dataset.locked = "1";
  $("signin").hidden = false; $("signoutBtn").hidden = true; $("acct").textContent = ""; $("stopBtn").hidden = true; $("cmd").hidden = true; $("resumeBtn").hidden = true;
  clearInterval(SV.timer); SV.key = ""; SV.hash = "";
  svLoad(true);
  SV.timer = setInterval(() => svLoad(false), 30000);
}
function signedIn(j) {
  TOKEN = j.csrf;
  clearInterval(SV.timer); SV.gen++; SV.playing = false; $("sst").textContent = "";
  delete document.querySelector("main").dataset.locked;
  $("signin").hidden = true; $("signoutBtn").hidden = false; $("signinMsg").textContent = "";
  $("acct").textContent = "You: " + j.account.slice(0, 4) + "…" + j.account.slice(-4);
}
async function boot() {
  if (SIGNIN) {
    const r = await fetch("/api/session").catch(() => undefined);
    if (!r || !r.ok) return locked();
    signedIn(await r.json());
  }
  await load();
  schedule();
  listen();
}
$("signinBtn").onclick = async () => {
  $("signinBtn").disabled = true; $("signinMsg").style.color = ""; $("signinMsg").textContent = "Approve the sign-in in your wallet…";
  try { signedIn(await signInWithWallet("the owner of this agent")); await boot(); }
  catch (e) { $("signinMsg").textContent = String((e && e.message) || e); $("signinMsg").style.color = "var(--red)"; }
  $("signinBtn").disabled = false;
};
$("signoutBtn").onclick = async () => { await fetch("/api/signout", { method: "POST" }).catch(() => {}); locked(); };
/** A run's result: the first line as the headline; a model's "- item" lines below it as a quiet list. */
function resHTML(t) {
  const lines = String(t || "").split("\\n"), head = [], items = [];
  for (const l of lines) { const m = /^[-•]\\s*(.+)$/.exec(l); if (m) items.push(m[1]); else if (items.length) items[items.length - 1] += " " + l; else head.push(l); }
  return '<p class="res">' + esc(head.join(" ")) + '</p>' + (items.length ? '<ul class="resl">' + items.map((x) => '<li>' + esc(x) + '</li>').join("") + '</ul>' : "");
}
/** Who can spend for the owner: the agent, their other agents, and the apps that ask the agent to buy. */
let connectOpen = false, made = null, connectErr = "";
const STATUS_WORD = { paid: "Paid", refunded: "Refunded", refused: "Refused", declined: "Declined", waiting: "Waiting for you", not_completed: "Not completed" };
function lastOf(os) {
  const o = os.slice().sort((x, y) => (x.last < y.last ? 1 : -1))[0];
  if (!o) return "Nothing yet";
  return (STATUS_WORD[o.status] || cap(o.status)) + (o.status === "paid" && o.total ? " " + num(o.total) : "") + " · " + hm(o.last);
}
function mcpUrl() { const u = S.mcpUrl || "/mcp"; return /^https?:/.test(u) ? u : location.origin + u; }
function crew() {
  const A = AGENT(), C = S.connected;
  if (!C) return "";
  const stopped = S.credentialState === "revoked";
  const own = S.orders.filter((o) => !o.by);
  let h = '<div class="whead"><div><h3 id="crewTitle">Who can spend for you</h3><p class="wlede">All of them answer to your signed rules. Stop ' + A + ' and every one of them is refused.</p></div>' +
    '<button class="btn" data-connect="1" aria-expanded="' + connectOpen + '">' + (connectOpen ? "Close" : "Connect an app") + '</button></div>';
  if (connectOpen) h += connectBox();
  h += '<ul class="wl"><li class="wr"><span class="cav" aria-hidden="true">' + esc(S.agentName.charAt(0)) + '</span><span><span class="wn">' + A + '</span><span class="ws">Your shopping agent · its key never leaves the signer</span></span>' +
    '<span class="wend"><span class="st' + (stopped ? " off" : "") + '">' + (stopped ? "Stopped" : "Ready") + '</span><span>' + esc(lastOf(own)) + '</span></span></li>';
  for (const x of S.others || []) {
    h += '<li class="wr"><span class="cav ext" aria-hidden="true">Ξ</span><span><span class="wn">' + esc(cap(x.label)) + '</span><span class="ws">An Ethereum-key agent, bound to you on Concordium, with its own signed rules</span></span>' +
      '<span class="wend"><span>' + esc(lastOf(S.orders.filter((o) => o.by === x.label))) + '</span></span></li>';
  }
  h += '</ul><p class="wsub">Apps that ask ' + A + ' to buy</p>';
  if (!C.length) h += '<p class="wempty">None yet. Connect Claude Code, Cursor or your own bot: it asks, ' + A + ' checks your rules and pays.</p>';
  else h += '<ul class="wl">' + C.map((t) => '<li class="wr"><span class="cav app" aria-hidden="true">' + esc(t.label.charAt(0).toUpperCase()) + '</span><span><span class="wn">' + esc(t.label) + '</span><span class="ws">' +
    (t.lastUsedAt ? "Last asked " + hm(t.lastUsedAt) + " · " + t.calls + (t.calls === 1 ? " request" : " requests") : "Connected " + hm(t.createdAt) + " · not used yet") + '</span></span>' +
    '<span class="wend"><button class="wx" data-revoke="' + esc(t.id) + '">Disconnect</button></span></li>').join("") + '</ul>';
  return h;
}
function connectBox() {
  if (made) {
    const url = mcpUrl(), cc = 'claude mcp add --transport http signet ' + url + ' --header "Authorization: Bearer ' + made.token + '"';
    const js = JSON.stringify({ mcpServers: { signet: { type: "http", url, headers: { Authorization: "Bearer " + made.token } } } }, null, 2);
    return '<div class="cx"><p class="cxok"><b>' + esc(made.label) + ' is connected.</b> Copy this now: the token is shown only once.</p>' +
      '<h5>Claude Code</h5><code class="cmd">' + esc(cc) + '</code><button class="cpy" data-copy="' + esc(cc) + '">Copy command</button>' +
      '<h5>Cursor, or any MCP client that takes a URL and headers</h5><code class="cmd">' + esc(js) + '</code><button class="cpy" data-copy="' + esc(js) + '">Copy config</button>' +
      '<p class="cxn">Then ask it in your own words, for example “use Signet to buy one sourdough loaf”. What it buys shows up here, anything over your rules waits for your wallet, and Disconnect cuts it off.</p></div>';
  }
  return '<div class="cx"><p class="cxok">Let another app ask ' + AGENT() + ' to buy. It gets ' + AGENT() + "'s shopping tools, never its key, and your rules still decide every payment." + '</p>' +
    '<form id="connectForm"><label class="vh" for="cxLabel">Name this app</label><input id="cxLabel" maxlength="40" autocomplete="off" placeholder="Name this app, e.g. Claude Code on my laptop"><button class="btn blue" type="submit">Create access</button></form><p class="cxerr" role="alert">' + esc(connectErr) + '</p></div>';
}
function renderCrew() {
  const v = $("cxLabel") ? $("cxLabel").value : "", f = document.activeElement && document.activeElement.id === "cxLabel";
  setHTML("crew", crew());
  $("crew").hidden = !S.connected || !S.orders;
  if ($("cxLabel")) { if (v) $("cxLabel").value = v; if (f) $("cxLabel").focus(); }
}
document.addEventListener("submit", async (e) => {
  if (e.target.id !== "connectForm") return;
  e.preventDefault();
  try { const r = await post("/api/agents", { label: $("cxLabel").value }); made = { label: r.label, token: r.token }; connectErr = ""; }
  catch (err) { connectErr = err.message; }
  await load(); renderCrew();
});
/** The Ask panel's tasks, grouped by what Signet will do, each with its expected outcome, shop and list price. */
const GROUPS = { "Everyday": "g-pay", "Needs you": "g-ask", "Should be refused": "g-refuse", "After delivery": "", "Other agents": "" };
function taskList() {
  const groups = Object.keys(GROUPS).concat(S.tasks.map((x) => x.group || "Everyday").filter((g) => !(g in GROUPS)));
  return [...new Set(groups)].map((g) => {
    const ts = S.tasks.filter((x) => (x.group || "Everyday") === g);
    if (!ts.length) return "";
    return '<section class="tg ' + (GROUPS[g] || "") + '"><h3>' + esc(g) + '</h3>' + ts.map((x) =>
      '<div class="trow' + (x.running ? " on" : "") + '"><button class="tgo" data-task="' + esc(x.id) + '"' + (S.busy ? " disabled" : "") + ' title="' + esc(x.detail || "") + '"><span class="tl">' + esc(x.label) + '</span>' +
      (x.outcome ? '<span class="to">' + esc(x.outcome) + '</span>' : "") + '</button><span class="tside">' +
      (x.amount ? '<span class="tamt">' + num(x.amount) + '</span>' : "") + (x.shop ? '<span class="tshop">' + esc(x.shop) + '</span>' : "") +
      (x.id !== "external" ? '<button class="tpre" data-preview="' + esc(x.id) + '"' + (S.busy ? " disabled" : "") + ' title="Check it against your rules without buying">Preview</button>' : "") + '</span></div>').join("") + '</section>';
  }).join("");
}
const panelOpen = () => !$("askPanel").hidden;
function openPanel() {
  $("askPanel").hidden = false; $("askBtn").setAttribute("aria-expanded", "true"); $("askNote").textContent = "";
  const f = S && S.canAsk && !S.busy ? $("askText") : document.querySelector("#tasks .tgo:not(:disabled)");
  if (f) f.focus();
}
function closePanel() { $("askPanel").hidden = true; $("askBtn").setAttribute("aria-expanded", "false"); }
$("askBtn").onclick = (e) => { e.stopPropagation(); panelOpen() ? closePanel() : openPanel(); };
$("askClose").onclick = () => { closePanel(); $("askBtn").focus(); };
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && panelOpen()) { closePanel(); $("askBtn").focus(); return; }
  const t = e.target, typing = t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
  if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey && !$("cmd").hidden && !panelOpen()) { e.preventDefault(); openPanel(); }
});
document.addEventListener("click", (e) => { if (panelOpen() && !e.target.closest("#cmd")) closePanel(); });
$("askForm").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("askText").value.trim();
  if (!text) return;
  try {
    await post("/api/ask", { text });
    $("askText").value = ""; closePanel(); renderPreview(); showNow = true; closedRun = null;
  } catch (err) { $("askNote").textContent = err.message; }
  return load();
};
async function post(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "x-signet-owner": TOKEN, "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const lockAll = (v) => ["stopBtn", "stopConfirm", "resumeBtn", "cancelBtn"].forEach((id) => ($(id).disabled = v));
$("stopBtn").onclick = () => { confirming = true; $("stopbox").hidden = false; $("msg").textContent = ""; $("stopConfirm").focus(); };
$("cancelBtn").onclick = () => { confirming = false; $("stopbox").hidden = true; $("msg").textContent = ""; };
$("stopConfirm").onclick = async () => {
  lockAll(true); $("msg").textContent = S.walletStop ? "Sign Stop in your wallet…" : "Revoking on Concordium…";
  try { const j = await act("stop"); $("msg").innerHTML = "Stopped. " + (j.explorer ? '<a href="' + esc(j.explorer) + '" target="_blank" rel="noopener">See the transaction</a>' : ""); }
  catch (e) { $("msg").textContent = "Not stopped: " + e.message; }
  confirming = false; $("stopbox").hidden = true; lockAll(false); await load();
};
// Stop and Resume: signed in the owner's wallet when the page can (the server only plans and dry-runs),
// otherwise by the server with an owner key (offline demo, or a key file on this machine).
async function act(kind) {
  if (!S.walletStop || !window.signetWallet) return post("/api/" + kind);
  const plan = await post("/api/wallet-tx/" + kind + "/plan");
  const tx = await window.signetWallet.sendPlanned(plan);
  $("msg").textContent = "Sent from your wallet. Waiting for Concordium to finalize…";
  return post("/api/wallet-tx/" + kind + "/settle", { tx });
}
$("resumeBtn").onclick = async () => {
  lockAll(true); $("msg").textContent = S.walletStop ? "Sign Resume in your wallet…" : "Restoring on Concordium…";
  try { const j = await act("resume"); $("msg").innerHTML = "Resumed. " + (j.explorer ? '<a href="' + esc(j.explorer) + '" target="_blank" rel="noopener">See the transaction</a>' : ""); }
  catch (e) { $("msg").textContent = "Not resumed: " + e.message; }
  lockAll(false); await load();
};
$("moreBtn").onclick = () => { days += 7; html.orders = null; render(); };
document.addEventListener("toggle", (ev) => { const d = ev.target; if (d && d.dataset && d.dataset.o) { if (d.open) open.add(d.dataset.o); else open.delete(d.dataset.o); } }, true);
function provider(timeout = 4000) {
  return new Promise((resolve, reject) => {
    if (window.concordium) return resolve(window.concordium);
    const t = setTimeout(() => (window.concordium ? resolve(window.concordium) : reject(new Error("Concordium wallet not found in this browser"))), timeout);
    window.addEventListener("concordium#initialized", () => { clearTimeout(t); resolve(window.concordium); }, { once: true });
  });
}
document.addEventListener("click", async (ev) => {
  const el = ev.target.closest("button");
  if (!el) return;
  if (el.dataset.copy) {
    try { await navigator.clipboard.writeText(el.dataset.copy); el.textContent = "Copied"; } catch { el.textContent = el.dataset.copy; }
    return;
  }
  if (el.dataset.close) { closedRun = el.dataset.close; return renderNow(); }
  if (el.dataset.see) {
    const d = document.querySelector('details[data-o="' + CSS.escape(el.dataset.see) + '"]');
    if (d) { d.open = true; d.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" }); }
    return;
  }
  if (el.dataset.unpreview) return renderPreview();
  if (el.dataset.connect) { connectOpen = !connectOpen; if (!connectOpen) made = null; connectErr = ""; renderCrew(); if (connectOpen && $("cxLabel")) $("cxLabel").focus(); return; }
  if (el.dataset.revoke) { el.disabled = true; try { await post("/api/agents/" + encodeURIComponent(el.dataset.revoke) + "/revoke"); } catch (e) { $("msg").textContent = e.message; } return load(); }
  if (el.dataset.preview) {
    const t = S.tasks.find((x) => x.id === el.dataset.preview);
    closePanel();
    try { renderPreview(el.dataset.preview, t ? t.label : el.dataset.preview, await post("/api/preview/" + encodeURIComponent(el.dataset.preview))); } catch (e) { $("msg").textContent = e.message; }
    const pv = document.querySelector("#preview .card"); if (pv) pv.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
    return;
  }
  if (el.dataset.cancelask) { el.disabled = true; try { await post("/api/ask/cancel"); } catch (e) { $("msg").textContent = e.message; } return load(); }
  if (el.dataset.task) {
    closePanel(); renderPreview();
    el.disabled = true; showNow = true; closedRun = null;
    try { await post("/api/tasks/" + encodeURIComponent(el.dataset.task)); } catch (e) { $("msg").textContent = e.message; }
    return load();
  }
  const id = el.dataset.approve || el.dataset.decline || el.dataset.idapp;
  if (!id) return;
  const a = S.approvals.find((x) => x.id === id);
  const st = document.querySelector('[data-status="' + id + '"]');
  const card = document.querySelector('.card[data-id="' + id + '"]');
  const lock = () => card && card.querySelectorAll("button").forEach((b) => (b.disabled = true));
  try {
    if (el.dataset.decline) { lock(); await post("/api/approvals/" + id, { approved: false }); }
    else if (el.dataset.idapp && a && a.kind === "wallet") {
      const box = document.querySelector('[data-qr="' + id + '"]');
      el.disabled = true;
      st.textContent = "Starting a secure link to the ID app…";
      const network = /mainnet/i.test(S.network) ? "mainnet" : /testnet/i.test(S.network) ? "testnet" : S.network;
      const vp = await window.signetWallet.presentWithIdApp(a.request, {
        network, title: a.title, identity: Boolean(a.card && a.card.kind === "person"),
        show: (link, qr) => {
          box.innerHTML = '<img alt="QR code: scan with the Concordium ID app" src="' + qr + '"><p>Scan with the <b>Concordium ID</b> app, then approve there. On this phone? <a href="' + esc(link) + '">Open the ID app</a>.</p>';
          box.hidden = false;
          st.textContent = "Waiting for the ID app…";
        },
        connected: () => { box.hidden = true; st.textContent = "Connected. Approve the request in the ID app…"; },
      });
      lock(); st.textContent = "Proof made. Sending it to " + S.agentName + "…";
      await post("/api/approvals/" + id, { presentation: vp });
    }
    else if (a && a.kind === "wallet") {
      st.textContent = "Connect this page in your wallet if asked, then approve…";
      const w = await provider();
      await w.requestAccounts(); // the wallet answers proof requests only from connected sites
      const vp = await w.requestVerifiablePresentationV1(a.request);
      lock(); st.textContent = "Proof made. Sending it to " + S.agentName + "…";
      await post("/api/approvals/" + id, { presentation: typeof vp.toJSON === "function" ? vp.toJSON() : vp });
    } else { lock(); await post("/api/approvals/" + id, { approved: true }); }
    shownApprovals = null; await load();
  } catch (e) { if (st) { st.textContent = String((e && e.message) || e); st.style.color = "var(--red)"; } }
});
boot();
</script></body></html>`;
}

export function workspace(role: "Buyer" | "Seller", english = false): string {
  return `<style>
    * {box-sizing:border-box}
    body {--primary:#234fe3;--text:#101729;--muted:#59647b;--border:#dce1ec;
      background:#f5f7fb;color:var(--text);font:15px/1.45 "Segoe UI",sans-serif;
      max-width:1136px;margin:0 auto 64px;padding:0 clamp(16px,4vw,54px);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    .mast,.heading,.brand,.actions,.clock,.clockface,.stockline {display:flex;align-items:center;gap:12px}
    .mast,.heading,.stockline {justify-content:space-between}
    .mast {height:76px;border-bottom:1px solid var(--border);font-size:13px;color:var(--muted)}
    .brand {font-size:19px;letter-spacing:-.75px;font-weight:700;color:var(--text);gap:8px}
    .mast strong {color:var(--primary);border-left:1px solid var(--border);padding-left:16px;margin-left:8px;font-size:14px;letter-spacing:0}
    .heading {margin:36px 0 22px;flex-wrap:wrap}
    h1 {font-size:clamp(26px,3vw,36px);line-height:1.2;letter-spacing:-1.3px;margin:4px 0}
    .caption,.eyebrow {font-size:13px;color:var(--muted)}
    .eyebrow {font-weight:600}
    .card {padding:23px 0;margin:0;background:transparent;border:none;border-bottom:1px solid var(--border);border-radius:0;overflow:auto;scroll-margin:16px}
    .hero {border-radius:20px;display:grid;grid-template-columns:1.8fr 1fr;background:white;padding:0;box-shadow:0 6px 22px #233b7709;border:1px solid var(--border);margin-bottom:12px}
    .stockpane,.clock {padding:clamp(24px,3vw,38px)}
    .stockpane {min-width:0;display:flex;flex-direction:column;justify-content:center}
    .stockpane b {display:block;font-size:clamp(52px,6vw,78px);line-height:1.14;font-weight:600;letter-spacing:-.065em;margin:4px 0 8px}
    .stockpane .eyebrow {font-size:16px;color:var(--text)}
    progress {appearance:none;width:100%;height:48px;border:none;margin:30px 0 9px;background:#e4e9f4;mask:repeating-linear-gradient(90deg,#000 0 1.48%,transparent 1.48% 2%)}
    progress::-webkit-progress-bar {background:transparent}
    progress::-webkit-progress-value {background:var(--primary)}
    progress::-moz-progress-bar {background:var(--primary)}
    .stockline {font-size:14px;font-weight:600}
    .clock {background:var(--primary);color:white;flex-direction:column;justify-content:center;gap:20px}
    .clockface {position:relative;flex-direction:column;justify-content:center;width:188px;height:188px;gap:0;font-size:14px}
    .clockface svg {position:absolute;inset:0;width:100%}
    .clockface strong {font-size:43px;letter-spacing:-2px;line-height:1.25}
    .clock button {background:white;color:#173dc5;border:none;width:100%;justify-content:center;min-height:48px;font-size:16px}
    button,a.btn,input:not([type=checkbox]) {min-height:42px;border-radius:9px;padding:9px 14px;font-size:14px}
    button,a.btn,summary {cursor:pointer;font-weight:600}
    button:enabled:hover,a.btn:hover {filter:brightness(.96);box-shadow:0 2px 8px #14235216}
    :focus-visible {outline:3px solid #d47700;outline-offset:3px}
    button.primary,button[type=submit] {background:var(--primary);color:white;border-color:var(--primary)}
    .actions {flex-wrap:wrap;gap:6px}
    .actions a.btn {background:transparent;border:1px solid transparent;color:var(--muted)}
    .actions a[aria-current],.actions a:hover {background:white;color:#1944cc;border-color:var(--border)}
    #seller-links {display:grid;grid-template-columns:repeat(3,1fr);gap:16px;margin-top:14px}
    #seller-links a {background:white;padding:19px;font-size:16px;gap:12px;border-radius:12px;justify-content:flex-start}
    #seller-links svg {color:var(--primary)}
    #seller-links a::after {margin-left:auto;color:#5c6982}
    .card[id]:not(#offers-section) {padding:20px;border-width:1px;border-radius:14px;margin:16px 0}
    .seller-card {min-width:0}
    .seller-card .badge {white-space:normal}
    .seller-card.recommended {border:1px solid var(--primary);background:white}
    .seller-card.approval,.seller-card.rejected {border-width:1px;background:white;opacity:1}
    .seller-card summary {margin:10px 0}
    th,td {padding:12px;min-width:86px}
    th {background:#e9edf6}
    .mono {font-size:12px}
    a {color:#1944cc}
    summary {font-size:14px;color:var(--muted)}
    @media(max-width:720px){
      .mast {height:62px}.brand {font-size:16px}.mast strong {padding-left:8px;margin:0;font-size:12px}
      .heading {margin:20px 0 14px}.hero {grid-template-columns:1fr}
      .clock {flex-direction:row;padding:16px;gap:12px}
      .clockface {width:118px;height:118px;flex-shrink:0;font-size:12px}
      .clockface strong {font-size:28px}
      .clock button {font-size:14px;padding:10px}
      #seller-links {gap:6px}
      #seller-links a {padding:13px 2px;flex-direction:column;font-size:14px;gap:5px}
      #seller-links a::after {display:none}
      .stockpane {padding:20px}progress {margin-top:18px;height:36px}
      .row button,.row a.btn {flex:1 1 auto;justify-content:center}
    }
  </style>
  <div class="mast"><div class="brand"><svg width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
    <path fill="#234fe3" d="M1 24 11 4h7L8 24zm10 0L21 4h7L18 24zm10 0 6-12 5 12z"/></svg>Material Rescue<strong>${role}</strong></div>${english ? "Simulation" : "Mô phỏng"}</div>`;
}

// The dial shows a time of day, not a live countdown.
export function dial(label: string, escapedTime = ""): string {
  return `<div class="clockface"><svg viewBox="0 0 200 200" aria-hidden="true">
    <circle cx="100" cy="100" r="88" stroke="white" opacity=".18" fill="none"/>
    ${Array.from({ length: 60 }, (_, i) =>
      `<path transform="rotate(${i * 6} 100 100)" d="M100 4v${i % 5 ? 6 : 14}" stroke="white" opacity="${i % 5 ? .55 : 1}" stroke-width="${i % 5 ? 1.5 : 3}"/>`
    ).join("")}
    </svg>${label}<strong id="clock-time">${escapedTime}</strong></div>`;
}

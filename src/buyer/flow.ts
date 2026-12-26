export type Lang = "vi" | "en";

let currentLang: Lang = new URLSearchParams(location.search).get("lang") === "en" ? "en" : "vi";
let currentSession = "";
let currentStep = 1;
let currentNoticeVi = "";
let currentNoticeEn = "";
let currentBusy = false;
let langChangeListener: ((lang: Lang) => void) | null = null;
let dialogFocusReturn: HTMLElement | null = null;

export const getLang = (): Lang => currentLang;
export const isEnglish = (): boolean => currentLang === "en";
export const t = (vi: string, en: string): string => (currentLang === "en" ? en : vi);

function applyStaticTranslations(): void {
  document.documentElement.lang = currentLang;
  document.querySelectorAll<HTMLElement>("[data-en]").forEach((el) => {
    if (!el.dataset.vi) {
      el.dataset.vi = el.textContent ?? "";
    }
    el.textContent = currentLang === "en" ? el.dataset.en! : el.dataset.vi;
  });

  document.title = t(
    "Material Rescue · Lò bánh mì chị Lan",
    "Material Rescue · Bakery procurement",
  );
  document
    .querySelector("progress")
    ?.setAttribute(
      "aria-label",
      t("Tồn kho so với nhu cầu", "Stock against requirement"),
    );

  const mastText = document.querySelector(".mast");
  if (mastText) {
    const lastNode = mastText.lastChild;
    if (lastNode && lastNode.nodeType === Node.TEXT_NODE) {
      lastNode.textContent = t("Mô phỏng", "Simulation");
    }
  }

  const clockLabel = document.querySelector(".clockface");
  if (clockLabel) {
    for (const node of Array.from(clockLabel.childNodes)) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
        node.textContent = t("Nhận trước", "Due before");
        break;
      }
    }
  }

  const langBtn = document.getElementById("btn-toggle-lang");
  if (langBtn) {
    langBtn.textContent = t("EN", "VI");
    langBtn.setAttribute(
      "aria-label",
      t("Switch language to English", "Chuyển sang tiếng Việt"),
    );
  }

  const newRunLink = document.getElementById("btn-new-run") as HTMLAnchorElement | null;
  if (newRunLink) {
    const nextUrl = new URL(newRunLink.href, location.origin);
    nextUrl.searchParams.set("lang", currentLang);
    newRunLink.href = nextUrl.pathname + nextUrl.search;
    newRunLink.textContent = t("Phiên mới", "New run");
  }

  const runEl = document.getElementById("run");
  if (runEl) {
    runEl.textContent = t("Phiên · ", "Session · ") + currentSession;
  }

  const stepLabels = t(
    "Kết nối|Báo giá|Giữ hàng|Kết quả",
    "Connect|Quotes|Reserve|Result",
  ).split("|");
  document.querySelectorAll("#steps li").forEach((li, i) => {
    const label = stepLabels[i] ?? "";
    const badge = li.querySelector("span");
    if (badge) {
      li.innerHTML = "";
      li.append(badge, document.createTextNode(` ${label}`));
    }
  });

  const activityLink = document.querySelector('.flowbar a[href="#activity"]');
  if (activityLink) {
    const countSpan = document.getElementById("count");
    activityLink.innerHTML = "";
    activityLink.append(document.createTextNode(`${t("Nhật ký", "Activity log")} `));
    if (countSpan) activityLink.append(countSpan);
  }

  document.querySelectorAll<HTMLAnchorElement>('a[id^="link-demo-"]').forEach((link) => {
    const url = new URL(link.href, location.origin);
    url.searchParams.set("lang", currentLang);
    link.href = url.pathname + url.search;
  });

  renderNotice();
}

function renderNotice(): void {
  const notice = document.getElementById("notice");
  if (!notice) return;
  notice.classList.toggle("busy", currentBusy);
  notice.textContent = t(currentNoticeVi, currentNoticeEn);
}

export function setLangInPlace(nextLang: Lang): void {
  if (nextLang === currentLang) return;
  currentLang = nextLang;
  const nextUrl = new URL(location.href);
  nextUrl.searchParams.set("session", currentSession);
  nextUrl.searchParams.set("lang", currentLang);
  history.replaceState(null, "", nextUrl.pathname + nextUrl.search);
  applyStaticTranslations();
  langChangeListener?.(currentLang);
}

export function mountFlow(
  session: string,
  onLangChange?: (lang: Lang) => void,
): void {
  currentSession = session;
  langChangeListener = onLangChange ?? null;

  document.querySelectorAll<HTMLElement>("[data-en]").forEach((el) => {
    if (!el.dataset.vi) {
      el.dataset.vi = el.textContent ?? "";
    }
  });

  const bar = document.querySelector(".actions")!;
  const langBtn = document.createElement("button");
  langBtn.id = "btn-toggle-lang";
  langBtn.type = "button";
  langBtn.className = "btn";
  langBtn.addEventListener("click", () => {
    setLangInPlace(currentLang === "en" ? "vi" : "en");
  });
  bar.append(langBtn);

  const fresh = document.createElement("a");
  fresh.id = "btn-new-run";
  fresh.className = "btn";
  fresh.href =
    "/?" +
    new URLSearchParams({
      session:
        (session.startsWith("demo-2") ? "demo-2-" : "demo-1-") +
        crypto.randomUUID().slice(0, 8),
      lang: currentLang,
    });
  bar.append(fresh);

  document
    .querySelector(".heading")!
    .insertAdjacentHTML(
      "afterend",
      `<ol id="steps">${[1, 2, 3, 4].map((i) => `<li><span>${i}</span> </li>`).join("")}</ol>
       <div class="flowbar"><span id="run"></span><a href="#activity"><span id="count">0</span></a></div>
       <div class="notice" role="status" id="notice"></div>`,
    );

  document.querySelectorAll<HTMLAnchorElement>('a[id^="link-demo-"]').forEach((link) => {
    const url = new URL(link.href, location.origin);
    url.searchParams.set("lang", currentLang);
    link.href = url.pathname + url.search;
    if (url.searchParams.get("session") === session) {
      link.setAttribute("aria-current", "page");
    }
  });

  for (const [id, cancel] of [
    ["consent-card", "btn-consent-decline"],
    ["hold-approval-card", "btn-cancel-hold"],
  ] as const) {
    const modal = document.getElementById(id) as HTMLDialogElement | null;
    if (!modal) continue;
    modal.addEventListener("cancel", (ev) => {
      ev.preventDefault();
      document.getElementById(cancel)?.click();
    });
    new MutationObserver(() => {
      if (modal.classList.contains("hidden")) {
        if (modal.open) modal.close();
        const prev = dialogFocusReturn;
        dialogFocusReturn = null;
        if (prev && prev.isConnected && !("disabled" in prev && (prev as HTMLButtonElement).disabled)) {
          prev.focus();
        }
      } else if (!modal.open) {
        if (document.activeElement instanceof HTMLElement) {
          dialogFocusReturn = document.activeElement;
        }
        modal.showModal();
        const primary =
          modal.querySelector<HTMLButtonElement>("button.primary") ??
          modal.querySelector<HTMLButtonElement>("button");
        primary?.focus();
      }
    }).observe(modal, { attributes: true, attributeFilter: ["class"] });
  }

  applyStaticTranslations();
  progressBi(1, "Khởi tạo phiên…", "Starting session…", true);
}

export function progressBi(
  step: number,
  viMessage: string,
  enMessage: string,
  busy = false,
): void {
  currentStep = step;
  currentNoticeVi = viMessage;
  currentNoticeEn = enMessage;
  currentBusy = busy;
  document.querySelectorAll("#steps li").forEach((el, i) => {
    el.className = i + 1 < step ? "done" : "";
    if (i + 1 === step) el.setAttribute("aria-current", "step");
    else el.removeAttribute("aria-current");
  });
  renderNotice();
}

export function progress(step: number, message: string, busy = false): void {
  progressBi(step, message, message, busy);
}

export function getCurrentStep(): number {
  return currentStep;
}

export function renderActivityFeed(
  entries: ReadonlyArray<{ time: string; seller_id: string; action: string; state: string }>,
): void {
  const feed = document.getElementById("events");
  if (!feed) return;
  feed.innerHTML = "";
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    const row = document.createElement("li");
    for (const field of [entry.time, entry.seller_id, entry.action, entry.state]) {
      const el = document.createElement("span");
      el.textContent = field;
      row.append(el);
    }
    feed.append(row);
  }
  const countEl = document.getElementById("count");
  if (countEl) countEl.textContent = String(entries.length);
}

(async () => {
  const TARGET_DATE = '2026-12-31';
  const TIMES = ['17:30', '17:00'];
  const FURIGANA = ['わかい', 'ゆみ'];
  const KANJI = ['若井', '由実'];
  const PHONE = '09056139990';
  const EMAIL = 'yumilkra@yahoo.co.jp';

  const banner = document.createElement('div');
  banner.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:999999;background:#c2185b;color:#fff;font-size:16px;font-weight:bold;padding:10px;text-align:center';
  document.body.appendChild(banner);
  const say = t => { banner.textContent = t; };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const fire = el => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); };
  const setValue = (el, v) => {
    const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
    fire(el);
  };
  const visible = el => !!el && el.offsetParent !== null;
  const nearText = (el, maxLen) => {
    let n = el;
    for (let i = 0; i < 8 && n; i++) {
      n = n.parentElement;
      if (n && n.textContent && n.textContent.length <= (maxLen || 200)) return n.textContent;
    }
    return n ? n.textContent || '' : '';
  };

  const DAY = String(parseInt(TARGET_DATE.slice(8), 10));
  say('歓天スクリプト：日付を選んでいます…');
  const dateInput = [...document.querySelectorAll('input')].find(i => /^\d{4}-\d{2}-\d{2}$/.test(i.value || ''));
  async function pickDate() {
    if (!dateInput) return false;
    if (dateInput.value === TARGET_DATE) return true;
    dateInput.click();
    await sleep(600);
    const cells = [...document.querySelectorAll('button, td, div, span, a')].filter(e => visible(e) && e.textContent.trim() === DAY && e.children.length === 0);
    const cell = cells.find(e => /calendar|datepicker|month|picker/i.test(((e.closest('div') || {}).className || '') + ' ' + ((e.parentElement || {}).className || ''))) || cells[0];
    if (cell) { cell.click(); await sleep(600); }
    return dateInput.value === TARGET_DATE;
  }
  await pickDate();

  const timeSelect = () => [...document.querySelectorAll('select')].find(s => [...s.options].some(o => o.text.trim() === '17:30'));
  say('歓天スクリプト：' + TIMES.join(' / ') + ' の開放を待っています…');
  let chosenTime = null;
  for (let i = 0; i < 240 && !chosenTime; i++) {
    const sel = timeSelect();
    if (sel) {
      for (const t of TIMES) {
        const opt = [...sel.options].find(o => o.text.trim() === t);
        if (opt && !opt.disabled && opt.value !== '') {
          setValue(sel, opt.value);
          if (sel.value === opt.value) { chosenTime = t; break; }
        }
      }
    }
    if (!chosenTime) { await pickDate(); await sleep(800); }
  }
  if (!chosenTime) { say('⚠ ' + TIMES.join(' / ') + ' が取れませんでした。画面を確認してください'); return; }
  say(TARGET_DATE + ' ' + chosenTime + ' を選択。残りを入力中…');

  const partySelects = [...document.querySelectorAll('select')].filter(s => [...s.options].some(o => o.text.trim() === '16'));
  for (const s of partySelects) {
    const lt = nearText(s, 60);
    if (lt.includes('大人')) setValue(s, '2');
    else if (lt.includes('子供')) setValue(s, '3');
  }

  const planBox = [...document.querySelectorAll('input[type=checkbox]')].find(c => nearText(c, 100000).includes('お席のみ'));
  if (planBox && !planBox.checked) planBox.click();

  const westin = [...document.querySelectorAll('input[type=radio]')].find(r => nearText(r, 60).includes('ウェスティン'));
  if (westin && !westin.checked) westin.click();

  const texts = [...document.querySelectorAll('input[type=text], input:not([type])')].filter(visible);
  const phone = texts.find(i => nearText(i, 60).includes('携帯電話'));
  if (phone) setValue(phone, PHONE);
  const email = texts.find(i => nearText(i, 60).includes('Eメール')) || [...document.querySelectorAll('input[type=email]')][0];
  if (email) setValue(email, EMAIL);
  const nameInputs = texts.filter(i => i !== phone && i !== email && /姓|名/.test(nearText(i, 60)) && !/その他|要望|アレルギー/.test(nearText(i, 60)));
  if (nameInputs.length >= 4) {
    setValue(nameInputs[0], FURIGANA[0]);
    setValue(nameInputs[1], FURIGANA[1]);
    setValue(nameInputs[2], KANJI[0]);
    setValue(nameInputs[3], KANJI[1]);
  }

  [...document.querySelectorAll('input[type=checkbox]')].filter(c => nearText(c, 300).includes('同意')).forEach(c => { if (!c.checked) c.click(); });

  await sleep(500);
  const goBtn = [...document.querySelectorAll('button')].find(b => b.textContent.includes('確定画面へ'));
  if (goBtn && !goBtn.disabled) {
    goBtn.click();
    say('確認画面へ進みました。カード入力と「確定する」をお願いします（10分以内）');
  } else {
    say('⚠ 「確定画面へ」が押せませんでした。入力内容を確認してください');
  }
})();

// Датчик у квартирі (ESP32 + PZEM-004T у розетці) -> що писати в канал і власнику.
// Чиста логіка без мережі: на вході знімок датчика, графік і пам'ять бота, на виході пости й питання власнику.
// Знімок S від прошивки: { t: зараз (unix), up: аптайм с, on: 0|1, v: вольти, p: [[початок, кінець|0, пік перед зникненням]], x: [[початок, кінець|0, пік]] }
export const NORM = [207, 253] // 230 В ±10%: тривога з 254 і 206 В (прошивка шле піки цілими)
const ZUBR = { hi: 255, back: 120 } // реле в щитку (ZUBR D25): вимикає від 255 В, повертає світло через 2 хв спокійної мережі (новий стрибок - відлік спочатку)
export const WARN = [210, 250] // попереджаємо раніше за реле (ZUBR рве з 255): прошивка з fw11 відкриває подію з 250 і 210 В
const X_GAP = 3600 // пост одразу (реле може вимкнути за секунди, а з ним і інтернет); нова подія не раніше ніж за годину після попередньої
const OFF = ["off", "maybe"]
const LOG_FROM = 1796330280 // 03.12.2026 22:38: раніше - наладка датчика (PZEM мовчав), у підсумки не беремо

const at = (ts) => { const d = new Date(ts * 1000); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` }
export const D = (sec) => {
  if (sec < 60) return `${Math.round(sec)} с`
  const m = Math.round(sec / 60)
  return m < 60 ? `${m} хв` : `${Math.floor(m / 60)} год${m % 60 ? ` ${m % 60} хв` : ""}`
}

// слот графіка на момент ts із картки { t0, today, tomorrow }
export const slotFrom = (c, ts) => {
  if (!c) return
  const i = Math.floor((ts - c.t0) / 1800)
  return i < 48 ? c.today?.[i] : c.tomorrow?.[i - 48]
}

export const fresh = (S, now) => !!S?.t && now - S.t < 600
// «світло є» старіє швидше: плата звітує раз на 20 с, а роутер гасне разом зі світлом (31.12 закріп ще 10 хв писав «є»)
export const litNow = (S, now) => fresh(S, now) && !!S.on && now - S.t < 180

// реле чи відключення? вольти, на яких реле в квартирі відрубало світло, або 0. Реле повертає світло за 2 хв спокійної мережі,
// тож 10+ хв без світла - відключення, навіть із просадкою перед ним (28.12: 171 В і аварія ДТЕК, а закріп годину писав «світло є»).
// Довше тримає лише справді небезпечна напруга від порога реле; аварію, яку назвав ДТЕК, на реле не списуємо
export function relay(S, [s, e, pk], now, mem) {
  if (mem?.em && s in mem.em) return 0
  if ((e || now) - s >= 600) return pk >= ZUBR.hi ? pk : 0
  return pk >= WARN[1] ? pk : lowTrip(S, s)
}

// світла немає в мережі, а не лише в нашій квартирі: не реле, не пауза, триває 10+ хв (як і пост «поза графіком»)
export function gridOff(S, mem, now) {
  if (mem?.pause || mem?.unsure || !fresh(S, now) || S.on) return false
  const o = (S.p || []).find(([, e]) => !e)
  return !!o && now - o[0] >= (mem?.early ? 60 : 600) && !relay(S, o, now, mem)
}

export function sensorLine(S, mem, now) {
  if (mem?.pause) return "⏸ Датчик у квартирі на паузі"
  if (!fresh(S, now) || S.on && !litNow(S, now)) return ""
  if (!S.on) {
    const o = (S.p || []).find(([, e]) => !e)
    // реле стоїть лише в нашій квартирі: у будинку світло є, але напруга небезпечна
    const v = o && relay(S, o, now, mem)
    if (v) return `🛡 Напруга в мережі поза нормою (${v} В): реле в квартирі з датчиком відключило її о ${at(o[0])}`
    if (mem?.unsure) return ""
    return `🔌 За датчиком світла немає${o ? ` з ${at(o[0])}` : ""}`
  }
  const v = Math.round(S.v)
  return `🔌 За датчиком світло є · напруга ${v} В${v > NORM[1] || v < NORM[0] ? " ⚠️" : ""} (о ${at(S.t)})`
}

// ДТЕК оголосив для будинку відключення поза графіком («Екстренні відключення», «Аварійні ремонтні роботи») -> { from, to }
const dt = (d) => { const m = d?.match(/(\d+):(\d+) (\d+)\.(\d+)\.(\d+)/); return m ? new Date(m[5], m[4] - 1, m[3], m[1], m[2]) / 1000 : 0 }
export const emergency = (h) => /екстрен|аварійн/i.test(h?.sub_type || "") && dt(h.start_date) ? { from: dt(h.start_date), to: dt(h.end_date) } : null

// датчик без світла - ще не відключення в будинку: власник, ідучи з дому, інколи вимикає квартиру сам (28.12).
// Поза графіком віримо, лише коли ДТЕК зараз показує відключення будинку або власник натиснув «Відключення» (mem.ok).
// Планове оголошення під час вимкнення за графіком не рахуємо: воно не доводить, що світла не буде й після нього
// 30.12: діють екстрені відключення (графік не діє), світло зникло за графіком і не повернулось - це мережа, а не квартира
export function confirm(S, slotAt, mem, now, h, noGraph) {
  mem.ok ??= {}; mem.unsure = mem.early = false
  const o = S && !S.on && (S.p || []).find(([, e]) => !e)
  if (!o) return
  const from = dt(h?.start_date), to = dt(h?.end_date), planned = OFF.includes(slotAt(now))
  if (from && from <= now && (!to || to > now) && (emergency(h) || !planned)) mem.ok[o[0]] = 1
  if (noGraph && OFF.includes(slotAt(o[0] + 900))) mem.ok[o[0]] = 1
  // 02.01: вимкнули о 00:50 замість 01:00, а закріп писав «не підтверджено». До 15 хв раніше графіка - це воно й є
  mem.early = !planned && now < o[0] + 900 && OFF.includes(slotAt(o[0] + 900))
  mem.unsure = !planned && !mem.early && !sure(mem, o[0])
}
const askKb = (s) => [[{ text: "📢 Відключення, в канал", callback_data: `oc:${s}` }, { text: "🙋 Це я вимкнув", callback_data: `om:${s}` }]]
const sure = (mem, s) => !!(mem.ok?.[s] || mem.em?.[s] !== undefined || mem.asked?.[s]?.ans === "ch")

export function sensorPlan(S, slotAt, mem, now, em) {
  const posts = [], owner = []
  mem.done ??= {}; mem.msgs ??= {}; mem.asked ??= {}

  // зв'язок із датчиком: мовчить 10 хв -> власнику один раз
  if (!fresh(S, now)) {
    if (S?.t && !mem.silentWarned && !mem.pause) { owner.push({ text: `📡 Датчик не на зв'язку з ${at(S.t)}. Перевірте живлення плати й Wi-Fi.` }); mem.silentWarned = true }
    return { posts, owner }
  }
  if (mem.silentWarned) { owner.push({ text: "📡 Датчик знову на зв'язку" }); mem.silentWarned = false }

  // пауза: «це я вимкнув» знімається сама, щойно світло повернулось; ручна нагадує про себе через 3 дні
  if (mem.pause?.until === "on" && S.on) { delete mem.pause; owner.push({ text: "▶️ Світло в квартирі є, датчик знову стежить" }) }
  if (mem.pause && now - mem.pause.since > 3 * 86400 && !mem.pause.warned) {
    owner.push({ text: "⏸ Датчик на паузі вже 3 дні. Увімкнути?", kb: [[{ text: "▶️ Увімкнути датчик", callback_data: "sr" }]] })
    mem.pause.warned = true
  }
  const paused = !!mem.pause
  const from = S.t - (S.up ?? 0) // до перезапуску плати історії немає
  const outs = (S.p || []).filter(([s]) => s >= from)
  const isMine = (s) => mem.asked[s]?.ans === "me"

  // key - один пост, який редагуємо, поки подія триває; recent - чи варто взагалі про неї писати
  const want = (key, recent, post) => {
    if (mem.done[key]) return
    if (!mem.msgs[key]) { if (paused) { mem.done[key] = 1; return } if (!recent) return }
    posts.push({ key, ...post })
  }

  // 0. аварійне відключення: ДТЕК назвав його сам, з графіком не порівнюємо («пізніше графіка» 24.12 о 14:25 збивало людей).
  // Пам'ятаємо в mem.em: ДТЕК прибирає оголошення, щойно світло дали
  mem.em ??= {}
  for (const [s, e] of outs) {
    if (em && Math.abs(s - em.from) <= 900) mem.em[s] = em.to
    if (!(s in mem.em)) continue
    const to = mem.em[s]
    let E = Math.floor(now / 1800) * 1800
    const planned = slotAt(E) === "off"
    while (slotAt(E) === "off") E += 1800
    want(`em:${s}`, !e, e ? { text: `💡 Світло дали о ${at(e)} після аварійного відключення (не було з ${at(s)}, за датчиком)`, loud: true, done: true }
      : { text: `⚠️ Аварійне відключення: світла немає з ${at(s)}. ${!to ? "Коли увімкнуть, ДТЕК не каже" : `ДТЕК ${now < to ? "обіцяє" : "обіцяв"} увімкнути до ${at(to)}`}${to && now >= to ? planned ? `, але вже діє вимкнення за графіком до ${at(E)}` : ", але світла досі немає" : ""}`, loud: true })
  }
  const isEm = (o) => o && o[0] in mem.em
  // пост, який порівнював аварійне з графіком (ДТЕК оголосив пізніше, ніж ми написали), прибираємо
  const drop = (key) => { mem.done[key] = 1; if (mem.msgs[key]) mem.msgs[key].delAt = now }
  // «схоже, реле» написали одразу, а світла так і немає: це відключення, прибираємо
  const notRelay = (o) => { if (mem.msgs[`t:${o[0]}`] && !relay(S, o, now, mem)) drop(`t:${o[0]}`) }

  // 1. світло зникло поза графіком
  for (const [s, e, pk] of outs) {
    notRelay([s, e, pk])
    if (isEm([s])) { drop(`o:${s}`); continue }
    if (OFF.includes(slotAt(s)) || OFF.includes(slotAt(s + 900))) continue // за графіком (або трохи раніше)
    const d = (e || now) - s
    // реле ZUBR відрубало квартиру на стрибку: пік перед зникненням або (пік проскочив між замірами) висока напруга і світло повернулось
    // не раніше затримки реле (повторні стрибки продовжують паузу; датчик після ZUBR їх не бачить)
    // просадка: прошивка з fw6 зберігає мінімум перед зникненням; старша - лише епізод низької напруги, що обірвався разом зі світлом
    // останній замір перед зникненням з 250 В або до 210 В = схоже, реле відрубало на перепаді: пишемо одразу (коли роутер на інверторі, плата це бачить наживо)
    const low = lowTrip(S, s)
    const byPeak = relay(S, [s, e, pk], now, mem), byDelay = pk >= ZUBR.hi - 15 && d >= ZUBR.back - 20
    if (byPeak || (e && d < 600 && byDelay)) {
      // уже є пост-попередження про цей перепад - його й оновлюємо (розділ 3), другого не треба
      if ((S.x || []).some(([xs, xe]) => xe && Math.abs(xe - s) <= 10 && mem.msgs[`x:${xs}`])) continue
      // реле лише в квартирі з датчиком: у сусідів без реле світло було, але з небезпечною напругою
      const why = low ? `🔻 О ${at(s)} просадка напруги: останній замір ${low} В` : `⚡️ О ${at(s)} стрибок напруги${pk >= WARN[1] ? `: останній замір ${pk} В` : ""}`
      // пишемо лише поки триває: пост «уже минуло» нікому не потрібен (подія лишається в журналі); після кінця - коротко і сам видаляється за годину
      want(`t:${s}`, !e, e
        ? { text: `${why}. Реле в квартирі з датчиком тримало живлення відключеним ${at(s)}–${at(e)}, зараз світло є (за датчиком)`, done: true, del: true }
        : { text: `${why}, і світло в квартирі з датчиком зникло: схоже, спрацював захист від перепадів. Без реле напруги краще вимкнути чутливу техніку (за датчиком)`, loud: true, urgent: true })
      continue
    }
    if (e && d < 120) continue // моргнуло
    // вимкнули раніше графіка: планове вимкнення в межах 3 год, і світло так і не повернулось до нього
    let T0 = Math.ceil(s / 1800) * 1800
    while (T0 - s <= 3 * 3600 && !OFF.includes(slotAt(T0))) T0 += 1800
    const early = T0 - s <= 3 * 3600 && (!e || e >= T0)
    const key = `o:${s}`, ask = mem.asked[s]
    if (isMine(s) || mem.done[key]) continue
    if (!ask && !mem.msgs[key] && !sure(mem, s)) {
      // спершу питаємо власника: квартиру міг знеструмити він сам
      if (paused) mem.done[key] = 1
      else if (now - s < 3 * 3600) owner.push({ ask: s, text: `⚫️ Датчик: світла немає з ${at(s)}, а за графіком воно мало бути.\nЦе відключення чи ви вимкнули квартиру самі? Без відповіді напишу в канал, лише якщо відключення підтвердить ДТЕК.`,
        kb: askKb(s) })
      continue
    }
    if (!mem.msgs[key] && !sure(mem, s)) continue
    const ahead = `⚫️ Світло вимкнули о ${at(s)}, на ${D(T0 - s)} раніше графіка: за графіком вимкнення з ${at(T0)} (за датчиком)`
    want(key, true, early ? { text: ahead, loud: !e, done: !!e }
      : e ? { text: `⚫️ Світла не було поза графіком: ${at(s)}–${at(e)}, ${D(d)} (за датчиком)`, loud: false, done: true }
      : { text: `⚫️ Світло зникло о ${at(s)} поза графіком, немає вже ${D(d)} (за датчиком)`, loud: true })
  }

  // 2. графік каже одне, а датчик бачить інше (перехід T, через 10 хв після нього)
  for (let T = Math.ceil((now - 6 * 3600) / 1800) * 1800; T <= now - 600; T += 1800) {
    const a = slotAt(T - 1), b = slotAt(T)
    if (!a || !b || a === b || a === "maybe" || b === "maybe" || T - 900 < from) continue
    if (b === "off") {
      let E = T; while (slotAt(E) === "off") E += 1800
      const o = outs.find(([s, e]) => s <= T + 600 && (!e || e > T - 900))
      if (o) { // вимкнули вчасно або вже не було; дали раніше графіка - пишемо, коли світло трималось 5 хв і не зникло знову
        const [os, oe] = o
        if (isEm(o)) { drop(`eon:${T}`); continue }
        if (oe && oe >= T && oe < E - 600 && S.on && now - oe >= 300 && !isMine(os) && !outs.some(([s]) => s > oe && s < E))
          want(`eon:${T}`, now - oe < 1800, { text: `💡 Світло дали о ${at(oe)}, на ${D(E - oe)} раніше графіка: за графіком мали о ${at(E)} (за датчиком)`, loud: true, done: true })
        continue
      }
      const late = outs.find(([s]) => s > T + 600 && s < E)
      if (isEm(late)) { drop(`lo:${T}`); continue }
      want(`lo:${T}`, late ? now - late[0] < 1800 : now - E < 1800,
        late ? { text: `💡 Світло вимкнули о ${at(late[0])}, на ${D(late[0] - T)} пізніше графіка (за датчиком)`, loud: false, done: true }
        : now < E ? { text: `💡 За графіком світло мали вимкнути о ${at(T)}, але воно досі є (за датчиком)`, loud: false }
        : { text: `💡 За графіком світла не мало бути ${at(T)}–${at(E)}, але його так і не вимкнули (за датчиком)`, loud: false, done: true })
    } else {
      const o = outs.find(([s, e]) => s <= T + 600 && (!e || e > T + 600))
      if (!o || isMine(o[0])) continue
      if (isEm(o)) { drop(`lon:${T}`); continue }
      const [s, e] = o
      if (!paused && !mem.msgs[`lon:${T}`] && !sure(mem, s)) {
        if (!e && !mem.asked[s] && !owner.some((x) => x.ask === s)) owner.push({ ask: s, text: `⚫️ За графіком світло мали дати о ${at(T)}, а датчик його не бачить.\nУ будинку досі немає чи ви вимкнули квартиру самі? Без відповіді напишу в канал, лише якщо відключення підтвердить ДТЕК.`, kb: askKb(s) })
        continue
      }
      want(`lon:${T}`, !e || now - e < 1800, e ? { text: `💡 Світло дали о ${at(e)}, на ${D(e - T)} пізніше графіка (за датчиком)`, loud: false, done: true }
        : { text: `⚫️ За графіком світло мали дати о ${at(T)}, але його досі немає: запізнення вже ${D(now - T)} (за датчиком)`, loud: true })
    }
  }

  // 3. напруга поза нормою: висока - від хвилини, низька - від 5 хв; короткі - тільки в тижневий підсумок
  for (const [s, e, pk] of S.x || []) {
    const d = (e || now) - s, hi = pk > 230
    const key = `x:${s}`
    if (!mem.msgs[key] && !mem.done[key]) { // нова подія: не частіше ніж раз на 2 год
      if (now - (mem.lastX ?? 0) < X_GAP) { mem.done[key] = 1; continue }
      if (!paused && !e) mem.lastX = now
    }
    // попередження лише поки напруга погана (гучно навіть уночі); скінчилась - той самий пост коротко, і за годину він зникає
    const head = hi ? "⚡️ Висока напруга" : "🔻 Низька напруга", peak = `${hi ? "максимум" : "мінімум"} ${pk} В`
    const cut = e && !S.on && outs.find(([os]) => Math.abs(os - e) <= 10)
    if (cut && !relay(S, cut, now, mem)) { drop(key); continue }
    const far = hi ? pk > NORM[1] : pk < NORM[0]
    // скінчилась разом зі світлом - схоже, реле: пост живе, доки світло не повернеться
    want(key, !e, e && !S.on ? { text: `${head} з ${at(s)}, ${peak}, о ${at(e)} світло зникло: схоже, спрацював захист від перепадів. Без реле напруги краще вимкнути чутливу техніку (за датчиком)` }
      : e ? { text: `✅ Напруга знову в нормі. ${head.slice(3)} була ${at(s)}–${at(e)}, ${peak} (за датчиком)`, done: true, del: true }
      : { text: `${head}: зараз ${Math.round(S.v)} В, ${peak}${far ? ", поза нормою" : ", на межі норми"}. Краще вимкнути чутливу техніку (за датчиком)`, loud: true, urgent: true })
  }
  log(S, mem, from)
  const wk = weekly(mem, now)
  if (wk) posts.push(wk)
  return { posts, owner }
}

const times = (n) => `${n} ${n % 10 === 1 && n % 100 !== 11 ? "раз" : [2, 3, 4].includes(n % 10) && ![12, 13, 14].includes(n % 100) ? "рази" : "разів"}`

// просадка, через яку могло спрацювати реле: лише епізод низької напруги (3+ заміри поспіль), що обірвався разом зі світлом.
// один низький замір у момент зникнення - це сам провал при відключенні ДТЕК (04.12 о 04:06: 243 В, потім 197 В і 0), не реле
export const lowTrip = (S, s) => (S.x || []).find(([, xe, xp]) => xp <= WARN[0] && xe && Math.abs(xe - s) <= 5)?.[2] || 0

// журнал завершених подій для тижневого підсумку (і для скарги на напругу)
function log(S, mem, from) {
  mem.log ??= []
  for (const [k, list] of [["p", S.p], ["x", S.x]]) for (const [s, e, pk] of list || []) {
    if (!e || s < from || mem.log.some((l) => l[0] === k && l[1] === s)) continue
    mem.log.push([k, s, e, k === "p" && pk > 0 && pk <= WARN[0] && !lowTrip(S, s) ? 0 : pk])
  }
}

// неділя після 20:00 - тихий підсумок за 7 днів, раз на тиждень
export function weekly(mem, now) {
  const d = new Date(now * 1000), wkKey = `w:${now - (now % 86400)}`
  if (d.getDay() !== 0 || d.getHours() < 20 || mem.lastWeek && now - mem.lastWeek < 5 * 86400) return
  const L = (mem.log || []).filter((l) => now - l[1] < 7 * 86400 && l[1] >= (mem.logFrom ?? LOG_FROM))
  const isTrip = (l) => l[3] >= ZUBR.hi || (l[2] - l[1] < 600 && (l[3] >= ZUBR.hi - 15 || (l[3] > 0 && l[3] <= WARN[0])))
  const trips = L.filter((l) => l[0] === "p" && isTrip(l)), outs = L.filter((l) => l[0] === "p" && !isTrip(l) && l[2] - l[1] >= 120)
  const hi = L.filter((l) => l[0] === "x" && l[3] > NORM[1]), lo = L.filter((l) => l[0] === "x" && l[3] < NORM[0])
  const off = outs.reduce((a, l) => a + l[2] - l[1], 0)
  const lines = [
    "📊 Тиждень за датчиком",
    `⚫️ Світла не було: ${outs.length ? `${times(outs.length)}, разом ${D(off)}` : "жодного разу"}`,
    `🛡 Небезпечна напруга, реле відключало квартиру з датчиком: ${trips.length ? times(trips.length) : "жодного разу"}`,
    // «не було» не пишемо: датчик після ZUBR, реле відрубує квартиру раніше, ніж датчик побачить пік - нуль тут не правда
    hi.length && `📈 Висока напруга (від 254 В): ${times(hi.length)}, максимум ${Math.max(...hi.map((l) => l[3]))} В`,
    lo.length && `🔻 Низька напруга (до 206 В): ${times(lo.length)}, мінімум ${Math.min(...lo.map((l) => l[3]))} В`,
  ].filter(Boolean)
  return { key: wkKey, text: lines.join("\n"), loud: false, done: true }
}

// стара пам'ять (ключі з часом) - геть через 2 доби
export function prune(mem, now) {
  for (const k of ["done", "msgs"]) for (const key of Object.keys(mem[k] || {})) if (now - Number(key.split(":")[1]) > 2 * 86400) delete mem[k][key]
  for (const k of ["asked", "em", "ok"]) for (const s of Object.keys(mem[k] || {})) if (now - Number(s) > 2 * 86400) delete mem[k][s]
  if (mem.log) mem.log = mem.log.filter((l) => now - l[1] < 8 * 86400)
}

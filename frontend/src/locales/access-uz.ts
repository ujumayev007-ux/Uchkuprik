// 1.19.0: balance, sign-in approvals, account management, remote access and updates.
// Uzbek (Latin).
export const balance = {
  title: 'Hisob balansi',
  subtitle:
    'Dastur egasi (Owner) kiritgan to‘lovlar va oylik tarif yechimlari.',
  current: 'Joriy balans',
  tariff: 'Oylik tarif',
  nextCharge: 'Keyingi yechim sanasi',
  monthsCovered: 'Balans yetadigan oylar',
  state: {
    OFF: 'Tarif belgilanmagan',
    OK: 'Hammasi joyida',
    LOW: 'Balans kam',
    GRACE: 'Imtiyozli muddat',
    BLOCKED: 'Bloklangan',
  } as Record<string, string>,
  history: 'Balans tarixi',
  noHistory: 'Hali to‘lov yoki yechim yo‘q.',
  col: {
    at: 'Sana va vaqt',
    kind: 'Turi',
    amount: 'Summa',
    reason: 'Izoh',
    after: 'Qoldiq',
  },
  kind: {
    TOPUP: 'To‘lov',
    CHARGE: 'Oylik tarif',
    ADJUST: 'Tuzatish',
    REFUND: 'Qaytarish',
  } as Record<string, string>,
  syncedAt: 'Oxirgi sinxronlash',
  asOf: 'Markazdagi holat vaqti',
  never: 'Hali sinxronlanmagan',
  refresh: 'Yangilash',
  refreshing: 'Markaz bilan tekshirilmoqda…',
  refreshed: 'Balans markazdan yangilandi.',
  offline:
    'Markaziy server bilan aloqa yo‘q. Ko‘rsatilgan balans — oxirgi sinxronlangan holat; internet tiklangach o‘zi yangilanadi.',
  unlinked:
    'Bu server markaziy serverga ulanmagan, shuning uchun balans ko‘rinmaydi. Dastur sotuvchisiga murojaat qiling.',
  waiting:
    'Balans hali kelmagan. Server markaz bilan har daqiqada bog‘lanadi — birozdan so‘ng «Yangilash» ni bosing.',
  loadError: 'Balansni yuklab bo‘lmadi.',
  open: 'Batafsil',
  periodFor: 'Davr',
  recent: 'Oxirgi amallar',
  allHistory: 'Balans tarixi →',
};

export const appUpdates = {
  nav: 'Versiya va yangilanishlar',
  title: 'Versiya va yangilanishlar',
  subtitle:
    'O‘rnatilgan va eng so‘nggi versiyalar. Yangilanishlar markaziy serverdan imzolangan holda keladi va SHA-256 bilan tekshiriladi.',
  check: 'Yangilanishni tekshirish',
  checked: 'Tekshirildi.',
  offline:
    'Markaziy server bilan aloqa yo‘q. Oxirgi ma’lum holat ko‘rsatilmoqda. Internet tiklangach qayta tekshiring.',
  unlinked:
    'Bu server markaziy serverga ulanmagan — avtomatik yangilanish yo‘q. Quyidagi qo‘lda yangilash yo‘lidan foydalaning.',
  lastContact: 'Markaz bilan oxirgi aloqa',
  never: 'Hali bo‘lmagan',
  col: {
    app: 'Dastur',
    installed: 'O‘rnatilgan',
    latest: 'Eng so‘nggi',
    date: 'Chiqarilgan sana',
    status: 'Holat',
  },
  apps: {
    server: 'FastFood Server (Kassa kompyuteri)',
    terminal: 'FastFood Terminal (Kassa, Oshxona, Ofitsiant, TV kompyuterlari)',
    android: 'Android ilova (Ofitsiant, Oshxona, TV)',
    web: 'Shu oynadagi panel',
  },
  status: {
    current: 'Eng so‘nggi versiya',
    available: 'Yangi versiya bor',
    waitingIdle: 'Ochiq buyurtmalar yopilishini kutmoqda',
    serverFirst: 'Avval serverni yangilang',
    unknown: 'Noma’lum',
    downloading: 'Yuklanmoqda… {percent}%',
    failed: 'Xato',
  },
  install: 'Yangilash',
  installHere: 'Shu kompyuterda yangilash',
  downloadApk: 'APK yuklab olish',
  notesTitle: 'Nima yangilik',
  confirm:
    'FastFood {version} o‘rnatilsinmi? Fayl yuklab olinadi, imzo va SHA-256 tekshiriladi, keyin dastur yopilib o‘rnatuvchi ochiladi. Ma’lumotlar saqlanib qoladi.',
  confirmServer:
    'Server yangilanishidan oldin ma’lumotlar bazasining zaxira nusxasi avtomatik olinadi va tekshiriladi. Yangilash vaqtida terminallar bir necha daqiqa serverga ulana olmaydi.',
  activeOrders:
    'Ochiq buyurtmalar: {count} ta. Savdo to‘xtatilmasligi uchun server faqat barcha buyurtmalar yopilgach yangilanadi — dastur o‘zi qayta ishga tushmaydi.',
  started: 'O‘rnatuvchi ishga tushdi. Ko‘rsatmalarga amal qiling.',
  serverWindowOnly:
    'Server yangilanishini faqat Kassa kompyuteridagi FastFood Server oynasida o‘rnatish mumkin.',
  terminalOnly:
    'Terminal yangilanishi har bir Terminal kompyuterida, shu sahifaning o‘zida «Shu kompyuterda yangilash» tugmasi bilan o‘rnatiladi.',
  orderTitle: 'Yangilash tartibi',
  order: [
    'Savdo tugagach (ochiq buyurtma qolmaganda) yangilang.',
    'Avval FastFood Server (Kassa kompyuteri) yangilanadi — o‘rnatuvchi oldin ma’lumotlar zaxirasini oladi.',
    'Keyin har bir FastFood Terminal kompyuteri yangilanadi (Terminal hech qachon serverdan yangi bo‘lmaydi).',
    'Oxirida telefon/planshetlardagi Android ilova yangilanadi (APK).',
  ],
  recoveryTitle: 'Xato bo‘lsa nima qilish kerak',
  recovery: [
    'Yuklab olish uzilsa yoki SHA-256 mos kelmasa — hech narsa o‘rnatilmaydi; internetni tekshirib qayta urining.',
    'O‘rnatish yarmida to‘xtasa — o‘rnatuvchini qaytadan ishga tushiring; ma’lumotlar papkasi (FastFood-Data) o‘chirilmaydi.',
    'Yangi versiya ishga tushmasa (orqaga qaytarish): eski versiya o‘rnatuvchisini qayta o‘rnating va yangilashdan oldin olingan zaxirani (FastFood-Data\\backups) «Sozlamalar → Zaxira nusxalar» bo‘limidan tiklang yoki qo‘llab-quvvatlash xizmatiga murojaat qiling.',
  ],
  manualTitle: 'Internetsiz (qo‘lda) yangilash',
  manual: [
    'Dastur sotuvchisidan FastFood-Server-Setup-X.Y.Z.exe, FastFood-Terminal-Setup-X.Y.Z.exe va FastFood-X.Y.Z.apk fayllarini fleshkada oling (har biri yonida SHA256.txt bo‘ladi).',
    'Fayl xeshini tekshiring: PowerShell’da Get-FileHash fayl.exe — natija SHA256.txt dagi bilan bir xil bo‘lishi kerak.',
    'Yuqoridagi tartibda o‘rnating: avval Server, keyin Terminallar, keyin APK.',
  ],
  size: '{mb} MB',
  minVersion: 'Markaz talab qiladigan eng kichik versiya: {version}',
};

export const ownerAccounts = {
  title: 'Akkauntlar va kirish huquqlari',
  subtitle:
    'Barcha restoranlardagi xodimlar: login, rol, holat va kirish qurilmalari. Restoran serveri ma’lumotni har daqiqada yuboradi.',
  privacy:
    'Mavjud parollarni hech kim — na Owner, na Admin — ko‘ra olmaydi: ular faqat xesh ko‘rinishida saqlanadi. Siz parolni tiklashingiz (vaqtinchalik parol berish), seanslarni tugatishingiz, akkauntni o‘chirib qo‘yishingiz va qurilmalarni bekor qilishingiz mumkin.',
  search: 'Ism, login, restoran yoki qurilma bo‘yicha qidirish…',
  allCustomers: 'Barcha mijozlar',
  allStatuses: 'Barcha holatlar',
  allDevices: 'Barcha qurilma holatlari',
  filter: {
    ACTIVE: 'Faol',
    DISABLED: 'O‘chirilgan',
    DELETED: 'O‘chirib tashlangan',
    LOCKED: 'Qulflangan',
    PENDING: 'Qurilma tasdiq kutmoqda',
    REMOTE: 'Masofaviy kirish',
    MUST_CHANGE: 'Parolni almashtirishi kerak',
  } as Record<string, string>,
  deviceStatus: {
    PENDING: 'Tasdiq kutilmoqda',
    APPROVED: 'Tasdiqlandi',
    REJECTED: 'Rad etildi',
    EXPIRED: 'Muddati tugadi',
    REVOKED: 'Bekor qilindi',
    BLOCKED: 'Qurilma bloklangan',
  } as Record<string, string>,
  export: 'CSV eksport',
  exportHint: 'Eksportda parol, PIN, xesh yoki tokenlar yo‘q.',
  count: '{count} ta akkaunt',
  empty: 'Mos akkaunt topilmadi.',
  col: {
    person: 'Xodim',
    place: 'Mijoz / restoran',
    roles: 'Rollar',
    status: 'Holat',
    devices: 'Kirish qurilmalari',
    last: 'Oxirgi kirish / faollik',
    actions: 'Amallar',
  },
  mustChange: 'Parolni almashtirishi kerak',
  locked: 'Qulflangan',
  remote: 'masofaviy',
  disabledBecause: 'Sabab: {reason}',
  server: 'Server: {name} ({version})',
  reported: 'Ma’lumot vaqti: {time}',
  action: {
    reset: 'Parolni tiklash',
    sessions: 'Seanslarni tugatish',
    disable: 'O‘chirib qo‘yish',
    enable: 'Tiklash',
    unlock: 'Qulfdan chiqarish',
    history: 'Kirishlar tarixi',
    revoke: 'Bekor qilish',
    block: 'Bloklash',
    reopen: 'Qayta so‘rashga ruxsat',
  },
  confirmReset:
    '{name} uchun vaqtinchalik parol yaratilsinmi? Eski parol ishlamay qoladi, barcha seanslar tugaydi. Xodim birinchi kirishda yangi parol o‘rnatadi.',
  confirmSessions: '{name} ning barcha ochiq seanslari tugatilsinmi?',
  confirmEnable: '{name} akkaunti qayta faollashtirilsinmi?',
  confirmDevice: '«{device}» qurilmasi uchun amal: {action}. Davom etilsinmi?',
  reasonTitle: 'Sabab',
  reasonRequired: 'Akkauntni o‘chirib qo‘yish uchun sababni yozing.',
  reasonPlaceholder: 'Masalan: ishdan bo‘shadi',
  queued:
    'Buyruq restoran serveriga yuborildi. Server markaz bilan bog‘langanda (odatda 1 daqiqa ichida) bajariladi.',
  tempTitle: 'Vaqtinchalik parol',
  tempWarning:
    'Bu parol faqat HOZIR ko‘rinadi va hech qayerda saqlanmaydi. Uni xodimga shaxsan yoki xavfsiz yo‘l bilan bering. Xodim kirgach yangi parol o‘rnatishi shart.',
  tempUser: 'Login: {username} · Biznes kodi restoran sozlamalarida',
  copy: 'Nusxa olish',
  copied: 'Nusxa olindi.',
  tempDone: 'Yopish (parol boshqa ko‘rinmaydi)',
  historyTitle: '{name} — kirishlar tarixi',
  noHistory: 'Bu xodim uchun kirish hodisalari yo‘q.',
  noteTitle: 'Owner izohi (faqat sizga ko‘rinadi)',
  noteSaved: 'Izoh saqlandi.',
};

export const ownerRemote = {
  button: 'Masofaviy kirish',
  on: 'Masofaviy kirish: yoqilgan ({code})',
  off: 'Masofaviy kirish: o‘chiq',
  title: 'Masofaviy kirish (fastfood.azum.uz orqali)',
  hint: 'Biznes kodi — restoran xodimlari kirishda yozadigan kod bilan bir xil bo‘lsin. Restoran egasi ham o‘z serverida (Admin → Kirish qurilmalari) masofaviy kirishni yoqishi kerak. Har bir yangi qurilma baribir restoran egasining tasdig‘ini kutadi.',
  code: 'Biznes kodi',
  allow: 'Yoqish',
  deny: 'O‘chirish',
  saved: 'Saqlandi. Server 1 daqiqa ichida ulanadi.',
  denied: 'Masofaviy kirish o‘chirildi.',
  confirmDeny:
    'Bu server uchun masofaviy kirish o‘chirilsinmi? Ochiq masofaviy seanslar uziladi.',
};

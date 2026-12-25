// Keys form the localization boundary; add reviewed ru/en catalogs in a later increment.
export const messages = {
  live: 'Xizmat ishlayapti.',
  ready: 'Tizim ulanishi tayyor.',
  unavailable:
    'Tizimga ulanish vaqtincha mavjud emas. Keyinroq qayta urinib ko‘ring.',
  notFound: 'So‘ralgan manzil topilmadi.',
  forbiddenOrigin: 'Ushbu manbadan ulanishga ruxsat berilmagan.',
  rateLimited:
    'So‘rovlar soni oshib ketdi. Birozdan keyin qayta urinib ko‘ring.',
  internal: 'Kutilmagan xatolik yuz berdi. Qayta urinib ko‘ring.',
  validation: 'Kiritilgan ma’lumotlarni tekshiring.',
  invalidCredentials: 'Login yoki parol noto‘g‘ri.',
  invalidPin: 'PIN-kod noto‘g‘ri.',
  notRestaurantServer:
    'Bu markaziy (Owner) server: restoran xodimlarining hisoblari bu yerda saqlanmaydi. Terminalni restoran serveriga — Kassa kompyuterining manziliga ulang (masalan http://192.168.1.11:8787).',
  backupUnavailable:
    'Zaxira nusxalar shu kompyuterdagi FastFood Server ilovasida ishlaydi (yangi versiya kerak).',
  backupInvalid: 'Bu fayl FastFood zaxira nusxasi emas yoki shikastlangan.',
  backupVerifyFailed:
    'Zaxira nusxa tekshiruvdan o‘tmadi (tiklab ko‘rilganda maʼlumotlar mos kelmadi).',
  backupFailed: 'Zaxira nusxa olinmadi. Server jurnalini tekshiring.',
  backupPassword: 'Parol noto‘g‘ri yoki fayl shikastlangan.',
  backupConfirm: 'Tasdiqlash uchun TIKLASH so‘zini yozing.',
  offsiteFolder:
    'Bu papkaga yozib bo‘lmadi. To‘liq yo‘lni kiriting (masalan D:\\FastFood-zaxira yoki \\\\server\\zaxira) va disk ulanganini tekshiring.',
  backupPartialConflict:
    'Tanlangan maʼlumotlarni tiklab bo‘lmadi (hozirgi maʼlumotlar bilan to‘qnashuv). Hech narsa o‘zgarmadi.',
  printMayDuplicate:
    'Bu chek allaqachon chop etilgan bo‘lishi mumkin. Qayta yuborsangiz, ikkinchi chek chiqishi mumkin — tasdiqlang.',
  creditNotAllowed:
    'Qarzga (nasiya) yoki xona hisobiga yozish faqat shunday ish rejimida mumkin.',
  creditLimit:
    'Qarz limiti yetmaydi. Avval eski qarzni to‘lang yoki limitni oshiring.',
  creditAccountClosed: 'Bu qarz hisobi yopilgan.',
  creditNotSettled:
    'Hisobda to‘lanmagan qarz bor. Avval qarzni to‘liq to‘lang.',
  workflowSchedule:
    'Buyurtmani belgilangan vaqtga qoldirish faqat rejalashtirilgan buyurtma yoki banket ish rejimida mumkin.',
  telegramOff: 'Restoran Telegram boti sozlanmagan yoki o‘chirilgan.',
  telegramNoChat:
    'Bu mijozning Telegram chati topilmadi. Mijoz botga /start yozib, o‘z raqamini yuborishi kerak.',
  printRuleOff: 'Bu chek turini chop etish o‘chirilgan (Chop etish qoidalari).',
  printInProgress: 'Chek hozir printerga yuborilmoqda. Biroz kuting.',
  workflowInvalid:
    'Ish rejimida xatolar bor. Tekshiruv natijasini ko‘rib, tuzating.',
  workflowSource:
    'Ish rejimi bo‘yicha bu joyda bunday buyurtma qabul qilinmaydi (masalan, bu zonada faqat kassa buyurtma oladi).',
  workflowPaymentFirst:
    'Ish rejimi bo‘yicha avval to‘lov qilinadi, keyin buyurtma oshxonaga yuboriladi.',
  workflowAdvance:
    'Ish rejimi bo‘yicha avval avans to‘lanishi kerak, keyin buyurtma oshxonaga yuboriladi.',
  workflowApproval:
    'Ish rejimi bo‘yicha bu buyurtmani tasdiqlash huquqingiz yo‘q.',
  workflowEdit:
    'Ish rejimi bo‘yicha oshxonaga yuborilgan buyurtmani o‘zgartirib bo‘lmaydi. Menejerga murojaat qiling.',
  workflowDiscount:
    'Ish rejimi bo‘yicha bu buyurtmaga chegirma berib bo‘lmaydi.',
  importFile:
    'Excel faylini o‘qib bo‘lmadi. “Excel namunasini yuklab olish” orqali olingan .xlsx faylni to‘ldirib yuklang.',
  importTooMany: 'Bir martada ko‘pi bilan 500 ta taom yuklash mumkin.',
  deviceDisabled:
    'Bu terminal administrator tomonidan vaqtincha o‘chirilgan. Administratorga murojaat qiling.',
  productImageTooLarge:
    'Rasm juda katta (kichraytirilgandan keyin ham 1 MB dan oshdi). Boshqa rasm tanlang.',
  pinInUse:
    'Bu PIN-kod boshqa xodimda bor. Har bir xodimga alohida PIN-kod bering.',
  agentUnavailable:
    'Bu kompyuterdagi FastFood agenti bu amalni bajara olmaydi (eski versiya yoki server kompyuteri emas). Restoran serverini yangilang; hozircha faqat Owner’dagi nomni o‘zgartirish mumkin.',
  hostnameInvalid:
    'Windows nomi 1–15 belgi bo‘lsin: lotin harflari, raqamlar va “-” (faqat raqamdan iborat bo‘lmasin).',
  deviceStateConflict:
    'Qurilmaning hozirgi holatida bu amalni bajarib bo‘lmaydi.',
  accountLocked:
    'Juda ko‘p noto‘g‘ri urinish. Hisob vaqtincha bloklandi, keyinroq urinib ko‘ring.',
  unauthenticated: 'Iltimos, tizimga kiring.',
  forbidden: 'Bu amal uchun ruxsatingiz yo‘q.',
  mfaRequired: 'Ikki bosqichli tasdiqlash kodi talab qilinadi.',
  mfaSetupRequired: 'Davom etish uchun ikki bosqichli himoyani yoqing.',
  mfaInvalid: 'Tasdiqlash kodi noto‘g‘ri yoki eskirgan.',
  reauthRequired: 'Bu amal uchun parolingizni qayta kiriting.',
  passwordChangeRequired: 'Davom etish uchun parolingizni almashtiring.',
  tenantSuspended:
    'Biznes hisobi to‘xtatilgan. Qo‘llab-quvvatlash xizmatiga murojaat qiling.',
  deviceRequired: 'Bu amal faqat ro‘yxatdan o‘tgan qurilmada bajariladi.',
  devicePending:
    'Bu qurilma ro‘yxatdan o‘tkazildi va Owner tasdig‘ini kutmoqda. Tasdiqlangach o‘zi ishga tushadi.',
  conflict: 'Bunday yozuv allaqachon mavjud.',
  loginDevicePending:
    'Bu qurilmadan birinchi marta kiryapsiz. Tasdiq kutilmoqda: avval restoran Admini, kerak bo‘lsa restoran egasi (Owner) tasdiqlaydi. Tasdiqlangach kirish o‘zi davom etadi.',
  loginDeviceRejected:
    'Bu qurilmadan kirish rad etilgan. Admin yoki restoran egasi «Kirish qurilmalari» bo‘limida «Qayta so‘rashga ruxsat» tugmasini bosgach, qayta kiring.',
  loginDeviceBlocked:
    'Bu qurilma bloklangan. Faqat restoran egasi (Owner) blokdan chiqarishi mumkin.',
  loginDeviceOwnerOnly: 'Bu amalni faqat restoran egasi (Owner) bajaradi.',
  loginDeviceNotYours:
    'Bu so‘rovga siz javob bera olmaysiz: u restoran egasining (Owner) tasdig‘ini kutmoqda yoki sizning vakolatingizdan tashqarida.',
  relayOffline:
    'Restoran serveri hozir markaz bilan bog‘lanmagan. Kassa kompyuteri yoqilganini va internetga ulanganini tekshiring.',
  relayTimeout:
    'Restoran serveri javob bermadi. Birozdan so‘ng qayta urinib ko‘ring.',
  relayCodeTaken: 'Bu biznes kodi boshqa server uchun band.',
  relayUnavailable:
    'Bu biznes kodi uchun masofaviy kirish yoqilmagan yoki restoran serveri hozir ulanmagan.',
  remoteAccessOff:
    'Bu restoranga masofadan (fastfood.azum.uz orqali) kirish yoqilmagan. Restoran egasi Admin → «Kirish qurilmalari» bo‘limida yoqishi mumkin.',
  loginDeviceRequestStale:
    'Bu so‘rovga endi javob berib bo‘lmaydi: muddati tugagan yoki unga allaqachon javob berilgan.',
  weakPassword:
    'Parol kamida 10 ta belgidan iborat bo‘lishi va harf hamda raqamni o‘z ichiga olishi kerak.',
  lastOwner: 'Kamida bitta faol biznes egasi qolishi kerak.',
  branchRequired: 'Avval filialni tanlang.',
  categoryCycle: 'Kategoriya o‘zining ichki kategoriyasiga joylashtirilmaydi.',
  variantRequired:
    'Mahsulotda kamida bitta faol o‘lcham yoki variant bo‘lishi kerak.',
  inUse: 'Bu yozuv ishlatilmoqda va o‘chirib bo‘lmaydi.',
  invalidTransition: 'Buyurtma holatini bunday o‘zgartirib bo‘lmaydi.',
  kitchenAcceptRequired:
    'Avval buyurtmani «Qabul qilish» tugmasi bilan tasdiqlang.',
  kitchenRejected: 'Bu buyurtmani oshxona rad etgan.',
  itemUnavailable: 'Tanlangan taom hozir mavjud emas.',
  invalidModifiers: 'Qo‘shimchalar to‘g‘ri tanlanmagan.',
  overpaid:
    'Bu o‘zgarishdan keyin to‘langan summa buyurtma summasidan oshib ketadi. Avval pulni qaytaring.',
  shiftRequired: 'To‘lov qabul qilish uchun kassa smenasini oching.',
  shiftAlreadyOpen: 'Bu kassada smena allaqachon ochiq.',
  shiftNotClosed: 'Z-hisobot smena yopilgandan keyin tayyor bo‘ladi.',
  amountExceedsDue: 'To‘lov summasi qolgan qarzdan oshmasligi kerak.',
  insufficientCash: 'Berilgan naqd pul to‘lov summasidan kam.',
  notFullyPaid: 'Buyurtma to‘liq to‘lanmagan.',
  refundExceedsPayment: 'Qaytarish summasi to‘lov summasidan oshmasligi kerak.',
  paidOrderCancel:
    'To‘langan buyurtmani bekor qilishdan oldin pulni qaytaring.',
  providerNotConfigured: 'Bu to‘lov usuli hali ulanmagan.',
  orderClosed: 'Yopilgan buyurtmani o‘zgartirib bo‘lmaydi.',
  insufficientStock: 'Omborda mahsulot yetarli emas.',
  unknownUnit: 'O‘lchov birligi noto‘g‘ri.',
  purchaseClosed: 'Bu xarid allaqachon qabul qilingan yoki bekor qilingan.',
  sameWarehouse: 'Bir xil omborga ko‘chirib bo‘lmaydi.',
  insufficientPoints: 'Mijozda yetarli ball yo‘q.',
  customerRequired: 'Avval buyurtmaga mijozni biriktiring.',
  couponInvalid: 'Promokod yaroqsiz yoki muddati tugagan.',
  couponExhausted: 'Promokoddan foydalanish limiti tugagan.',
  couponMinOrder: 'Promokod uchun buyurtma summasi yetarli emas.',
  feedbackExists: 'Bu buyurtma uchun fikr allaqachon qoldirilgan.',
  zoneMinOrder: 'Bu hudud uchun buyurtma summasi yetarli emas.',
  orderNotReady: 'Buyurtma hali tayyor emas.',
  consentRequired: 'Avval joylashuvni ulashishga rozilik bering.',
  periodClosed: 'Bu oy moliyaviy jihatdan yopilgan. O‘zgartirib bo‘lmaydi.',
  alreadyClockedIn: 'Siz allaqachon ishga kelganingizni belgilagansiz.',
  notClockedIn: 'Avval ishga kelganingizni belgilang.',
  payrollLocked: 'Ish haqi davri tasdiqlangan, o‘zgartirib bo‘lmaydi.',
  featureNotInPlan:
    'Bu imkoniyat joriy tarifingizga kirmaydi. Tarifni yangilang.',
  planLimitReached:
    'Tarif limitiga yetildi. Ko‘proq qo‘shish uchun tarifni yangilang.',
  planUsageExceeds: 'Joriy foydalanish tanlangan tarif limitlaridan oshadi.',
  signupDisabled: 'Ro‘yxatdan o‘tish vaqtincha yopiq.',
  confirmMismatch: 'Tasdiqlash matni mos kelmadi.',
  branchFranchised: 'Filial allaqachon boshqa franchayziga biriktirilgan.',
  contractLocked: 'Faol yoki bekor qilingan shartnomani o‘zgartirib bo‘lmaydi.',
  territoryConflict: 'Bu hudud boshqa faol eksklyuziv shartnoma bilan band.',
  evidenceInvalid:
    'Rasm JPEG, PNG yoki WebP formatida va 2 MB dan oshmasligi kerak.',
  checklistClosed: 'Bu cheklist allaqachon yakunlangan.',
  checklistIncomplete:
    'Barcha bandlarni bajaring va kerakli rasmlarni yuklang.',
  selfApproval: 'O‘zingiz bajargan ishni o‘zingiz tasdiqlay olmaysiz.',
  capaRequired: 'Sabab va tuzatuvchi chorani kiriting.',
  incidentNotResolved:
    'Hodisani yopishdan oldin uni hal qilingan deb belgilang.',
  photoRequired: 'Bu vazifa uchun rasm talab qilinadi.',
  batchStatusInvalid: 'Partiya holatini bunday o‘zgartirib bo‘lmaydi.',
  telegramTokenInvalid: 'Telegram bot tokeni noto‘g‘ri yoki bot topilmadi.',
  apiKeyRequired: 'API kaliti talab qilinadi.',
  apiKeyInvalid: 'API kaliti noto‘g‘ri yoki bekor qilingan.',
  apiScopeMissing: 'API kalitida bu amal uchun ruxsat yo‘q.',
  webhookUrlInvalid: 'Webhook manzili ochiq HTTPS manzil bo‘lishi kerak.',
  licenseExpired:
    'Litsenziya muddati tugagan. Dastur egasi yangi kalit kiritishi kerak.',
  licenseBlocked:
    'Dastur sotuvchi tomonidan vaqtincha bloklangan. Iltimos, sotuvchiga murojaat qiling.',
  licenseInvalid:
    'Litsenziya kaliti noto‘g‘ri yoki boshqa kompyuter uchun berilgan.',
  approvalRequired: 'Bu xarajat uchun tasdiq kerak. So‘rov yuborildi.',
  monthNotFinished: 'Oy hali tugamagan. Hisobni oy tugagach chiqaring.',
  handoffRequired:
    'Buyurtmani olish uchun kassirga topshirish kodini ko‘rsating.',
  cashMismatch: 'Summa kuryer yig‘gan pulga mos emas.',
  deliveryOutOfRange: 'Manzil yetkazib berish masofasidan tashqarida.',
  referralInvalid:
    'Taklif kodi noto‘g‘ri yoki mijoz allaqachon xarid qilgan / taklif qilingan.',
  codeMissing: 'Bu buyurtma uchun faol kod yo‘q. Yangi kod yarating.',
  codeExpired: 'Kodning muddati tugagan. Yangi kod yarating.',
  codeLocked:
    'Juda ko‘p noto‘g‘ri urinish. Kod bloklandi — yangi kod yarating.',
  codeInvalid: 'Kod noto‘g‘ri.',
  ownerDeviceRequired:
    'Bu qurilma egasi (SUPER_OWNER) qurilmasi sifatida tasdiqlanmagan.',
  ownerDevicePending:
    'Qurilma tasdiqlash kutilmoqda. Tasdiqlangan qurilmadan ruxsat bering.',
  ownerDeviceRevoked: 'Bu qurilma bloklangan.',
  ownerMfaSetup: 'Avval ikki bosqichli himoyani yoqing.',
  featureDisabled: 'Bu imkoniyat dastur egasi tomonidan o‘chirilgan.',
  mediaInvalid:
    'Fayl qabul qilinmadi. Faqat PNG, JPEG, WEBP, GIF rasmlari va MP4/WEBM videolar mumkin.',
  mediaTooLarge: 'Fayl hajmi juda katta (rasm 3 MB, video 20 MB gacha).',
  mediaInUse:
    'Bu fayl reklama yoki dizaynda ishlatilmoqda. Avval uni olib tashlang.',
  staffLimit:
    'Bu rol uchun xodimlar soni dastur egasi belgilagan chegaraga yetdi. Yangi xodim qo‘shib bo‘lmaydi.',
  adInvalid: 'Reklama ma’lumotlari noto‘g‘ri.',
  discountLimit: 'Chegirma ruxsat etilgan chegaradan oshib ketdi.',
  serverUnreachable:
    'Yangi server manzili javob bermadi yoki bu o‘rnatish uchun tasdiqlanmadi. Manzilni tekshiring.',
  tableHasOrder:
    'Bu stolda faol buyurtma bor. Mavjud buyurtmaga taom qo‘shing yoki uni tahrirlang.',
  tableNotNeeded: 'Stolni faqat zaldagi (stolli) buyurtmaga belgilash mumkin.',
  offlineNotAllowed:
    'Internet yo‘qligida bu amalga ruxsat berilmagan. Aloqa tiklanishini kuting.',
  offlineExpired:
    'Oflayn ruxsat muddati tugadi. Yangi amallar internet tiklanguncha to‘xtatildi, saqlangan ma’lumotlar o‘zgarmadi.',
  onlineRequired:
    'Bu dastur faqat internet bilan ishlaydi. Aloqa tiklanguncha yangi amallar to‘xtatildi, saqlangan ma’lumotlar o‘zgarmadi.',
  deviceBlocked:
    'Qurilma dastur egasi tomonidan bloklangan. Sotuvchiga murojaat qiling.',
  cashierPanelOnly:
    'Oflayn rejimda buyurtmani faqat Kassa panelidan yaratish mumkin.',
  localDeviceRequired:
    'Oflayn rejimda faqat ro‘yxatdan o‘tgan qurilmalar ulanishi mumkin.',
  updateRequired:
    'Dasturning yangi versiyasini o‘rnatish shart. Joriy savdo tugagach yangilang.',
  clockRollback:
    'Soat orqaga surilgani aniqlandi. Davom etish uchun internetga ulaning.',
  licenseKeyInvalid: 'Litsenziya kaliti noto‘g‘ri yoki yaroqsiz.',
  activationLimit:
    'Bu litsenziya uchun kompyuterlar soni limitiga yetildi. Qurilmani almashtirish kerak.',
  controlSignatureInvalid: 'Qurilma imzosi noto‘g‘ri.',
  networkNotApproved:
    'Bu qurilma restoranning ruxsat etilgan tarmog‘ida emas. Restoran Wi‑Fi yoki LAN tarmog‘iga ulaning. Istisno faqat dastur sotuvchisi tomonidan beriladi.',
  itemInPreparation:
    'Bu taom oshxonada tayyorlanmoqda. Avval uni bekor qilishni so‘rang — oshpaz tasdiqlaydi.',
  tableClosed:
    'Bu stol vaqtincha yopilgan. Boshqa stolni tanlang yoki administrator stolni ochsin.',
  roomHasActiveOrders:
    'Bu zaldagi stollarda faol buyurtma bor. Avval buyurtmalarni yoping, keyin zalni o‘chiring.',
  categoryHasChildren:
    'Bu kategoriya ichida faol kichik kategoriyalar bor. Avval ularni boshqa kategoriyaga o‘tkazing yoki arxivlang.',
  stockItemInUse:
    'Bu mahsulot retseptlarda ishlatilmoqda. Avval uni retseptlardan olib tashlang yoki faqat faolsizlantiring.',
  userHasHistory:
    'Bu xodimning buyurtma va to‘lov tarixi bor, shuning uchun u butunlay o‘chirilmaydi: hisobi yopildi va ro‘yxatdan olib tashlandi, tarix saqlanib qoldi.',
  cannotDeleteSelf: 'O‘zingizni o‘chira olmaysiz.',
  agentOutdated:
    'Bu kompyuterdagi dastur eski: bu amalni bajara olmaydi. Restoran serverini yangilang, keyin qayta urinib ko‘ring.',
  balanceNegative:
    'Balans manfiy bo‘lib qolmaydi: ayiriladigan summa joriy balansdan katta. Summani kamaytiring.',
} as const;

export type MessageKey = keyof typeof messages;

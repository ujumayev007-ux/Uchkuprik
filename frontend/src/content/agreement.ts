// FastFood mijoz shartnomasi. Versiya o‘zgarsa, backend/src/modules/auth/agreement.routes.ts
// dagi AGREEMENT_VERSION ham o‘zgartiriladi: restoran egasi yangi matnni qayta qabul qiladi.
export const AGREEMENT_VERSION = '2026-12-24';

export const AGREEMENT_TITLE =
  'FastFood dasturidan foydalanish bo‘yicha mijoz shartnomasi';

export const AGREEMENT_INTRO =
  'Ushbu shartnoma FastFood dasturini yetkazib beruvchi (keyingi o‘rinlarda — «Yetkazib beruvchi») va dasturdan restoran, kafe yoki boshqa korxona nomidan foydalanuvchi mijoz (keyingi o‘rinlarda — «Mijoz») o‘rtasidagi munosabatlarni belgilaydi. Shartnomani Mijoz nomidan restoran egasi (Owner roli) qabul qiladi. Quyidagi bandlar xodimlar hisoblari, qurilmalar va ma’lumotlar xavfsizligiga oid majburiyatlarni tartibga soladi.';

export type AgreementClause = { title: string; text: string };

export const AGREEMENT_CLAUSES: AgreementClause[] = [
  {
    title: 'Xodimlarning login ma’lumotlari uchun Mijozning javobgarligi',
    text: 'Mijoz o‘z xodimlariga berilgan login, parol va PIN-kodlarni yaratish, ularni faqat tegishli xodimga topshirish va maxfiy saqlanishini ta’minlash uchun javobgar. Har bir xodim faqat o‘ziga berilgan hisobdan foydalanadi.',
  },
  {
    title: 'Hisobni ruxsatsiz boshqalar bilan bo‘lishish taqiqlanadi',
    text: 'Bitta xodim hisobidan bir nechta shaxsning foydalanishi, login yoki PIN-kodni boshqa xodimga, uchinchi shaxslarga yoki tashkilotdan tashqariga berish taqiqlanadi. Har bir xodim uchun alohida hisob ochiladi.',
  },
  {
    title: 'Ruxsat berilgan xodim hisoblari orqali bajarilgan amallar',
    text: 'Mijoz tomonidan ruxsat berilgan xodim hisobi bilan bajarilgan amallar (buyurtma, to‘lov, chegirma, qaytarish, ombor va sozlamalar o‘zgarishi) Mijozning amali hisoblanadi va ular uchun Mijoz javob beradi. Bu qoida Yetkazib beruvchi tizimidagi xato yoki buzilish natijasida yuz bergan amallarga tatbiq etilmaydi.',
  },
  {
    title:
      'Qo‘shimcha noutbuk va terminallarni ro‘yxatdan o‘tkazish va tasdiqlash',
    text: 'Qo‘shimcha noutbuk, kompyuter, planshet yoki telefon restoran serveriga (Kassa kompyuteriga) ulanib, belgilangan tartibda ro‘yxatdan o‘tkaziladi. Yangi qurilmadan parol bilan kirish restoran egasi tomonidan, yangi terminal esa Owner panelida tasdiqlangandan keyingina ishlaydi. Litsenziya cheklovlari va tasdiqlash tartibini chetlab o‘tishga urinish taqiqlanadi.',
  },
  {
    title: 'Qurilmalar va mahalliy tarmoqni himoya qilish',
    text: 'Mijoz restoran serveri o‘rnatilgan kompyuter, terminallar va mahalliy tarmoqni (Wi‑Fi, router) begona shaxslardan himoya qiladi: Wi‑Fi paroli, Windows hisobi paroli, qurilmalarni qarovsiz qoldirmaslik va ishonchsiz dasturlarni o‘rnatmaslik shular jumlasidandir.',
  },
  {
    title:
      'Yo‘qolgan qurilma, oshkor bo‘lgan parol va ruxsatsiz kirish haqida xabar berish',
    text: 'Qurilma yo‘qolsa yoki o‘g‘irlansa, parol yoki PIN-kod begonaga ma’lum bo‘lganda yoki ruxsatsiz kirishdan shubha tug‘ilganda Mijoz bu haqda darhol (imkon qadar 24 soat ichida) Yetkazib beruvchiga xabar beradi hamda tegishli qurilmani o‘chiradi yoki xodim parolini almashtiradi. Yetkazib beruvchi qurilmani bloklash, seanslarni yakunlash va hisobni qulfdan chiqarishda yordam beradi.',
  },
  {
    title:
      'Autentifikatsiya xavfsizligi va server sinxronizatsiyasi uchun Yetkazib beruvchining javobgarligi',
    text: 'Yetkazib beruvchi parol va PIN-kodlarni faqat bir tomonlama xesh ko‘rinishida saqlash, kirish tekshiruvini xavfsiz amalga oshirish, ko‘p marta noto‘g‘ri urinishda hisobni vaqtincha qulflash, restoran serveri va markaziy server o‘rtasidagi ma’lumot almashinuvini imzolangan va shifrlangan aloqa orqali ishonchli bajarish uchun javobgar. Yetkazib beruvchi o‘z dasturi yoki serveridagi xavfsizlik nuqsonlari uchun javobgarlikdan ushbu shartnoma bandlari orqali ozod bo‘lmaydi va bunday nuqson aniqlanganda uni tuzatish hamda Mijozni xabardor qilish majburiyatini oladi.',
  },
  {
    title:
      'Kirishlar, muvaffaqiyatsiz urinishlar va muhim amallarni audit jurnaliga yozish',
    text: 'Tizim xodimlarning kirishlari, muvaffaqiyatsiz urinishlar (sababi bilan), qurilmalarni tasdiqlash, parol va PIN o‘zgarishlari hamda muhim moliyaviy va boshqaruv amallarini o‘zgartirib bo‘lmaydigan audit jurnaliga yozadi. Ushbu yozuvlar restoran egasi va Owner paneli orqali vakolatli Yetkazib beruvchi xodimlariga xavfsizlik va qo‘llab-quvvatlash maqsadida ko‘rsatiladi.',
  },
  {
    title: 'Parol va PIN-kodlarning maxfiyligi',
    text: 'Parol va PIN-kodlar hech qachon ochiq matn ko‘rinishida saqlanmaydi, ko‘rsatilmaydi, Owner paneliga, xabarnomalarga yoki jurnallarga yuborilmaydi. Yetkazib beruvchi xodimlari Mijozdan parol yoki PIN-kodni so‘ramaydi; bunday so‘rov bo‘lsa, Mijoz uni rad etadi va Yetkazib beruvchiga xabar beradi.',
  },
  {
    title: 'Hisobni tiklash, parolni almashtirish va qurilmani almashtirish',
    text: 'Xodim parolini yoki PIN-kodini restoran egasi yoki administratori restoran serverida yangidan o‘rnatadi. Restoran egasining hisobini tiklash yoki server kompyuterini almashtirish Mijoz shaxsi tasdiqlangandan keyin, zaxira nusxadan foydalangan holda va litsenziya tartibiga muvofiq amalga oshiriladi.',
  },
  {
    title: 'Hisoblarni Owner tomonidan boshqarish va parollarni ko‘ra olmaslik',
    text: 'Owner (dastur egasi) Owner paneli orqali xodimlar hisoblarini boshqarishi mumkin: login, xodim, rol, restoran, holat va kirish qurilmalarini ko‘rish; parolni tiklash (bir martalik vaqtinchalik parol berish — xodim birinchi kirishda yangi parol o‘rnatishi shart); seanslarni yakunlash; qurilmani bekor qilish yoki bloklash; hisobni sabab ko‘rsatgan holda o‘chirib qo‘yish yoki tiklash. Biroq Owner ham, restoran administratori ham mavjud parol yoki PIN-kodni ko‘ra olmaydi, tiklab o‘qiy olmaydi va eksport qila olmaydi: ular faqat bir tomonlama xesh ko‘rinishida saqlanadi. Vaqtinchalik parol faqat yaratilgan paytda bir marta ko‘rsatiladi va hech qayerda saqlanmaydi. Har bir bunday amal sababi, vaqti va bajaruvchisi bilan audit jurnaliga yoziladi.',
  },
  {
    title: 'Masofaviy kirish (fastfood.azum.uz orqali)',
    text: 'Restoran serveriga internet orqali kirish faqat restoran egasi o‘z serverida va Owner markaziy serverda ruxsat berganda ishlaydi. Restoran serveri internetga port ochmaydi: u markaziy server bilan imzolangan chiquvchi aloqa o‘rnatadi. Masofadan kirgan har bir yangi qurilma restoran egasining tasdig‘ini kutadi; tasdiqlanmagan, rad etilgan, muddati o‘tgan yoki bloklangan qurilma tizimga kira olmaydi. Masofaviy kirish o‘chirilsa yoki internet uzilsa ham restoran serveri mahalliy tarmoqda to‘xtovsiz ishlashda davom etadi.',
  },
  {
    title:
      'Xodimlar hisoblarini dolzarb saqlash va ishdan ketganlarning kirishini o‘chirish',
    text: 'Mijoz xodimlar ro‘yxati, ularning rollari va ruxsatlarini dolzarb holda saqlaydi. Ishdan ketgan yoki vazifasi o‘zgargan xodimning hisobi darhol o‘chiriladi yoki cheklanadi, uning faol seanslari yakunlanadi va unga tegishli tasdiqlangan qurilmalar bekor qilinadi.',
  },
  {
    title:
      'Ma’lumotlarni himoya qilish, zaxira nusxalar va xizmat mavjudligi cheklovlari',
    text: 'Restoran ma’lumotlari asosan Mijozning restoran serverida saqlanadi; Yetkazib beruvchi ularni faqat xizmat ko‘rsatish, xavfsizlik va qonun talab qilgan hollarda qayta ishlaydi va uchinchi shaxslarga bermaydi. Dastur avtomatik zaxira nusxa olish imkonini beradi; zaxira nusxalarni muntazam tekshirish va server kompyuterini saqlash Mijoz zimmasida. Internet, elektr ta’minoti, Mijoz uskunasi yoki uchinchi tomon xizmatlaridagi uzilishlar sababli markaziy xizmat vaqtincha ishlamasligi mumkin; bunda restoran serveri mahalliy tarmoqda ishlashda davom etadi. Bu cheklov Yetkazib beruvchining o‘z aybi bilan yuz bergan ma’lumot yo‘qolishi yoki xavfsizlik buzilishi uchun javobgarligini istisno qilmaydi.',
  },
];

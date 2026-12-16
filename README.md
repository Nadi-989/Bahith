# باحث

موقع للبحث عن الأوراق العلمية، يبيّن بجانب كل ورقة هل مجلتها في سكوبس وما ربعها (Q1 إلى Q4). ويضم أيضاً فحصاً كاملاً للمجلة، وحفظ الأوراق، وتنزيلها بصيغ Excel و CSV و RIS و BibTeX.

## النشر على Netlify (مجاناً)

1. ارفع محتوى هذا المجلد كما هو إلى مستودع جديد في GitHub: `netlify.toml` ومجلد `public` ومجلد `netlify`.
2. ادخل [app.netlify.com](https://app.netlify.com) بحساب GitHub، ثم اختر **Add new project** ثم **Import an existing project** ثم **GitHub**، واختر المستودع.
3. اترك الإعدادات كما هي، واضغط **Deploy**. بعد دقيقة يصبح الموقع جاهزاً. من **Project configuration** ثم **Change project name** اختر اسماً مثل `bahith-iraq`، فيصير الرابط `bahith-iraq.netlify.app`.

> مهم: لا ترفع الملفات بالسحب والإفلات (Netlify Drop)، لأن هذه الطريقة لا تشغّل ملفات مجلد `netlify/functions` التي يحتاجها فحص سكوبس.

## تعديل معلومات المطوّرة

كل المعلومات في ملف `public/developer.js`: الاسم، والصفة، والنبذة، والروابط (Scopus و ORCID وغيرها). الرابط الفارغ لا يظهر في الصفحة. والصورة هي `public/developer.jpg`.

## (اختياري) زيادة رصيد البحث

يبحث الموقع في OpenAlex من متصفح كل زائر، فيأخذ كل زائر رصيده المجاني اليومي الخاص به. وإذا انتهى رصيد زائر ما، يعيد الموقع المحاولة عبر خادمه. لتقوية هذا الاحتياط، أنشئ مفتاحاً مجانياً من [openalex.org/settings/api](https://openalex.org/settings/api) وأضفه في Netlify من **Project configuration** ثم **Environment variables**، باسم `OPENALEX_API_KEY`.

## الخصوصية

مفتاح سكوبس لكل مستخدم يُحفظ في متصفحه فقط، ويمر عبر خادم الموقع إلى Elsevier مباشرة دون تخزين أو تسجيل.

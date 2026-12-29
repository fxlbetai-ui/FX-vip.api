FX API — নতুন Render + PostgreSQL সিস্টেম

ফাইল:
- server.js: API, Database tables, deposit approval/rejection, balance, popup messages
- admin.html: Admin Panel
- userscript.js: UID, game balance, popup polling
- aviator.html: আপনার গেম ফাইল (গেমের মূল UI/logic অক্ষত)
- N.html / B.html: Nagad / bKash deposit pages
- package.json, render.yaml

Render সেটআপ:
1) GitHub repository-তে ZIP extract করে সব ফাইল upload/replace করুন।
2) Render-এ একটি PostgreSQL database তৈরি করুন। Internal Database URL কপি করে Web Service-এর DATABASE_URL environment variable-এ দিন।
3) Environment Variables:
   DATABASE_URL = Render PostgreSQL Internal URL
   ADMIN_TOKEN = নিজে তৈরি করা দীর্ঘ random secret (কমপক্ষে 32 অক্ষর)
   USER_TOKEN_SECRET = দীর্ঘ random secret (কমপক্ষে 32 অক্ষর)
   DB_SSL = true
4) Build Command: npm install
   Start Command: npm start
5) Deploy শেষ হলে https://YOUR-SERVICE.onrender.com/health খুলে {"ok":true} দেখুন।
6) Admin: https://YOUR-SERVICE.onrender.com/admin
   ADMIN_TOKEN দিয়ে Login করুন।

Deposit flow:
- Payment page /api/deposit/submit-এ pending request পাঠায়।
- Admin Accept করলে SQL transaction-এ একবারই balance credit, total_deposit, transaction log এবং success popup তৈরি হয়।
- Reject করলে balance অপরিবর্তিত থাকে, rejection popup তৈরি হয়।
- Duplicate TrxID unique constraint দিয়ে আটকে যায়।
- UID Balance Add/Subtract এবং UID Popup Message Admin Panel-এ আছে।

গুরুত্বপূর্ণ:
- userscript.js-এ RX_API_BASE বর্তমানে https://fx-api-z4ht.onrender.com সেট করা আছে। Render service URL বদলালে এই লাইনটি নতুন URL দিয়ে বদলাবেন।
- N.html ও B.html-এ wallet API একই origin relative path ব্যবহার করে; তাই এই HTML ফাইলগুলো একই Render service-এর static hosting-এ থাকতে হবে।
- Render Web Service-এর ephemeral disk-এ DB রাখবেন না; PostgreSQL DATABASE_URL ব্যবহার করুন।
- আগের Firebase data স্বয়ংক্রিয়ভাবে PostgreSQL-এ কপি হবে না। পুরোনো balance/deposit history দরকার হলে আলাদা migration লাগবে।
- UID/token ব্যবস্থা shared browser UID-কে পরিচয় হিসেবে ধরে। বাস্তব অর্থের production ব্যবহারের আগে account login/OTP এবং stricter fraud controls যোগ করুন। Admin token কখনো কাউকে দেবেন না।

গেম ব্যালেন্স নিরাপত্তা:
বর্তমান API-তে browser থেকে BET (balance debit) অনুমোদিত। Browser-side WIN/CREDIT বন্ধ রাখা হয়েছে, কারণ client-side game result পরিবর্তন করে ভুয়া winnings যোগ করা সম্ভব। গেমের প্রকৃত ফলাফল যাচাই করে server-side payout endpoint যুক্ত না করা পর্যন্ত game WIN দিয়ে balance বাড়বে না। Deposit Accept এবং Admin Balance Add ঠিকভাবে server transaction-এ হবে।

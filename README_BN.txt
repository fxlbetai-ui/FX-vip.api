সংশোধিত Deposit + Admin + User ফাইল

ফাইল:
1) Admin_Updated.html — Render Backend API ব্যবহার করে Admin Panel
2) index.js — Render Node.js Backend
3) all_okay_aviator_click_fixed_v7.js — User script; Admin-এর per-user notifications পড়ে

মূল সংশোধন:
- Backend Admin message পাঠালে notifications/{uid}/{id} তে লিখে।
- User script এখন notifications/{নিজের PID} পড়ে এবং Admin-এর title/message দেখায়।
- আগের broadcast messages listener রাখা হয়েছে।
- Admin Panel message পাঠানোর পর notification path-ও দেখায়।

Render Environment Variables:
- FIREBASE_DATABASE_URL
- FIREBASE_SERVICE_ACCOUNT_JSON
- ADMIN_PASSWORD
- ADMIN_SESSION_SECRET (দীর্ঘ random secret ব্যবহার করুন)

Render:
Build Command: npm install
Start Command: npm start
Node: 20 বা তার পরের সংস্করণ।

গুরুত্বপূর্ণ:
- Firebase project এবং Database URL অবশ্যই User script-এর Firebase project-এর সঙ্গে একই হতে হবে:
  asraful-c4af7
- Service Account JSON/Private Key কাউকে পাঠাবেন না বা public repository-তে রাখবেন না।
- Admin_Updated.html-এর API_BASE বর্তমানে https://firebase-deposit-approval.onrender.com।
  Render-এ আপনার service URL আলাদা হলে HTML-এ API_BASE পরিবর্তন করুন।
- কোডের syntax check সফল হয়েছে; বাস্তব Render/Firebase login, deposit এবং message delivery পরীক্ষা করতে deploy করা server ও Firebase credentials দরকার।


নতুন Payment Number সেটিং:
- Admin Panel → Payment Numbers থেকে bKash ও Nagad নম্বর পরিবর্তন করুন।
- নম্বর Firebase-এর settings/paymentNumbers-এ সংরক্ষিত থাকবে।
- N.html / B.html-এ বাস্তব নম্বর hardcode রাখা নেই; API থেকে নম্বর লোড হবে।
- ডিপোজিট রিকোয়েস্ট Firebase depositRequests-এ pending হবে।
- Admin approve করলে users/{uid}/balance-এ একবারই টাকা যোগ হবে।
- রিকোয়েস্ট সফলভাবে জমা হলে ৩ সেকেন্ড পর পেমেন্ট ফ্রেম বন্ধ হয়ে আগের পেজে ফিরবে।
- নতুন API endpoint চালু করতে Render-এ আপডেট করা index.js deploy করতে হবে।

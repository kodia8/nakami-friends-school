const express = require("express");
const admin = require("firebase-admin");

const app = express();
app.disable("x-powered-by");
app.use(express.json({limit:"16kb"}));

const PORT = process.env.PORT || 3000;
const SCHOOL_EMAIL = "nakamifriends@gmail.com";
const ALLOWED_ORIGINS = new Set([
  "https://nakami-friends-school-zngf.onrender.com"
]);

app.use((req,res,next)=>{
  const origin=req.headers.origin;
  if(origin && ALLOWED_ORIGINS.has(origin)){
    res.setHeader("Access-Control-Allow-Origin",origin);
    res.setHeader("Vary","Origin");
  }
  res.setHeader("Access-Control-Allow-Methods","GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Content-Type, Authorization");
  if(req.method==="OPTIONS") return res.sendStatus(204);
  next();
});

let firebaseReady=false;
function getDb(){
  if(firebaseReady) return admin.firestore();
  const raw=process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if(!raw) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is not configured.");
  const serviceAccount=JSON.parse(raw);
  if(!admin.apps.length) admin.initializeApp({credential:admin.credential.cert(serviceAccount)});
  firebaseReady=true;
  return admin.firestore();
}

const rateLimits=new Map();
function limitPublic(req,res,next){
  const key=req.ip||"unknown",now=Date.now(),old=rateLimits.get(key);
  if(!old||now-old.start>10*60*1000){rateLimits.set(key,{start:now,count:1});return next();}
  old.count++;
  if(old.count>5) return res.status(429).json({error:"Too many enquiries. Please wait and try again."});
  next();
}

app.get("/healthz",(req,res)=>res.json({ok:true,service:"nakami-enquiry-api"}));

async function sendEnquiryEmail(enquiry,id){
  if(!process.env.RESEND_API_KEY||!process.env.MAIL_FROM) return {sent:false,reason:"EMAIL_NOT_CONFIGURED"};
  const safe=(v)=>String(v||"").replace(/[\r\n]+/g," ").slice(0,2000);
  const subject="New Nakami school enquiry: "+safe(enquiry.subject);
  const body=[
    "A new enquiry was submitted through the Nakami Friends Senior School website.",
    "",
    "Name: "+safe(enquiry.name),
    "Email: "+safe(enquiry.email),
    "Phone: "+safe(enquiry.phone||"Not provided"),
    "Subject: "+safe(enquiry.subject),
    "",
    "Message:",
    safe(enquiry.message),
    "",
    "Enquiry reference: "+id
  ].join("\n");
  const response=await fetch("https://api.resend.com/emails",{
    method:"POST",
    headers:{"Authorization":"Bearer "+process.env.RESEND_API_KEY,"Content-Type":"application/json"},
    body:JSON.stringify({from:process.env.MAIL_FROM,to:[SCHOOL_EMAIL],reply_to:enquiry.email,subject,text:body})
  });
  const result=await response.json().catch(()=>({}));
  if(!response.ok) throw new Error("Email provider rejected the message ("+response.status+"): "+(result.message||"unknown error"));
  return {sent:true,id:result.id||null};
}

app.post("/api/enquiry-email",limitPublic,async(req,res)=>{
  try{
    const d=req.body||{};
    if(d.website) return res.status(200).json({ok:true,skipped:true});
    const enquiry={
      name:String(d.name||"").trim(),
      email:String(d.email||"").trim(),
      phone:String(d.phone||"").trim(),
      subject:String(d.subject||"").trim(),
      message:String(d.message||"").trim()
    };
    if(enquiry.name.length<2||enquiry.name.length>100||enquiry.email.length>120||
       !/^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$/.test(enquiry.email)||
       enquiry.phone.length>25||enquiry.subject.length<2||enquiry.subject.length>100||
       enquiry.message.length<10||enquiry.message.length>2000){
      return res.status(400).json({error:"Please check the enquiry details."});
    }
    const mail=await sendEnquiryEmail(enquiry,"website-submission");
    if(!mail.sent) return res.status(503).json({error:"Email notification is not configured yet."});
    return res.json({ok:true,emailSent:true});
  }catch(error){
    console.error("Enquiry email error:",error.message);
    return res.status(502).json({error:"The email notification could not be sent."});
  }
});

app.post("/api/enquiries",limitPublic,async(req,res)=>{
  try{
    const d=req.body||{};
    if(d.website) return res.status(200).json({ok:true});
    const name=String(d.name||"").trim();
    const email=String(d.email||"").trim();
    const phone=String(d.phone||"").trim();
    const subject=String(d.subject||"").trim();
    const message=String(d.message||"").trim();
    if(name.length<2||name.length>100||email.length>120||!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)||
       phone.length>25||subject.length<2||subject.length>100||message.length<10||message.length>2000){
      return res.status(400).json({error:"Please check the required enquiry fields."});
    }
    const db=getDb();
    const doc=await db.collection("publicInquiries").add({
      name,email,phone,subject,message,status:"NEW",isRead:false,
      createdAt:admin.firestore.FieldValue.serverTimestamp(),
      source:"public-website",emailStatus:"PENDING"
    });
    try{
      const mail=await sendEnquiryEmail({name,email,phone,subject,message},doc.id);
      await doc.update({emailStatus:mail.sent?"SENT":"NOT_CONFIGURED",emailSentAt:mail.sent?admin.firestore.FieldValue.serverTimestamp():null,emailProviderId:mail.id||null});
      return res.status(201).json({ok:true,id:doc.id,emailSent:mail.sent,emailConfigured:mail.reason!=="EMAIL_NOT_CONFIGURED"});
    }catch(mailError){
      console.error("Enquiry email delivery failed:",mailError.message);
      await doc.update({emailStatus:"FAILED",emailError:String(mailError.message).slice(0,300)});
      return res.status(201).json({ok:true,id:doc.id,emailSent:false,emailConfigured:true,message:"Your enquiry was saved, but the email notification could not be delivered."});
    }
  }catch(error){
    console.error("Public enquiry error:",error.message);
    return res.status(503).json({error:"The enquiry service is temporarily unavailable. Please email nakamifriends@gmail.com."});
  }
});

app.post("/api/enquiries/:id/resend",async(req,res)=>{
  try{
    const token=String(req.headers.authorization||"").replace(/^Bearer\s+/i,"");
    if(!token) return res.status(401).json({error:"Sign-in required."});
    const db=getDb();
    const user=await admin.auth().verifyIdToken(token);
    const profile=await db.collection("users").doc(user.uid).get();
    if(!profile.exists||profile.data().role!=="ADMIN"||profile.data().active!==true||profile.data().email!==user.email){
      return res.status(403).json({error:"Administrator access required."});
    }
    const ref=db.collection("publicInquiries").doc(String(req.params.id));
    const snap=await ref.get();
    if(!snap.exists) return res.status(404).json({error:"Enquiry not found."});
    const mail=await sendEnquiryEmail(snap.data(),snap.id);
    if(!mail.sent) return res.status(503).json({error:"Email is not configured on this service yet."});
    await ref.update({emailStatus:"SENT",emailSentAt:admin.firestore.FieldValue.serverTimestamp(),emailProviderId:mail.id||null,emailError:admin.firestore.FieldValue.delete()});
    return res.json({ok:true,emailSent:true});
  }catch(error){
    console.error("Resend enquiry email failed:",error.message);
    return res.status(500).json({error:"Could not resend the notification email."});
  }
});

app.listen(PORT,()=>console.log("Nakami enquiry API listening on "+PORT));

const express = require('express');
const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const fs = require('fs');
const crypto = require('crypto');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const axios = require('axios');

const app = express();
app.use(cors());
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const SUPER_ADMIN_PASSWORD = process.env.ADMIN_PASS || "admin123";

if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');

const DEFAULT_RATES = {
    bwSingle1to20: 5, bwSingle21to50: 4, bwSingle50Plus: 3, bwSingleExtra: 3,
    bwDuplex1to20: 10, bwDuplex21to50: 6, bwDuplex50Plus: 5, bwDuplexExtra: 5,
    color1to10: 10, color10Plus: 5, colorExtra: 5,
    idSingleBW: 5, idSingleBWExtra: 3, idSingleColor: 10, idSingleColorExtra: 5,
    idDoubleBW: 10, idDoubleBWExtra: 3, idDoubleColor: 15, idDoubleColorExtra: 10
};

function genSecretKey() {
    return 'ap_' + crypto.randomBytes(6).toString('hex'); // Unpredictable Public QR Key
}

function genRefCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
    return code; // Chhota 6-digit Referral Code
}

const PLANS_FILE = 'plans.json';
if (!fs.existsSync(PLANS_FILE)) {
    fs.writeFileSync(PLANS_FILE, JSON.stringify({
        weeklyPrice: 49,
        monthlyPrice: 299,
        yearlyPrice: 2499,
        extraPcPrice: 99,
        referralEnabled: true,
        referralRewardDays: 14,
        adminUpiId: "7357900373@paytm",
        adminPaytmMid: ""
    }, null, 2));
}
function getPlans() { return JSON.parse(fs.readFileSync(PLANS_FILE)); }
function savePlans(data) { fs.writeFileSync(PLANS_FILE, JSON.stringify(data, null, 2)); }

const SHOPS_FILE = 'shops.json';
if (!fs.existsSync(SHOPS_FILE)) {
    fs.writeFileSync(SHOPS_FILE, JSON.stringify({
        "SHOP_101": {
            shopId: "SHOP_101",
            publicKey: genSecretKey(),
            referralCode: "VIP101",
            shopName: "Tanisha Cyber Cafe (Self Print Service)",
            address: "Gali No 5, T Point, Satguru Enclave, Gurgaon",
            phone: "7357900373",
            ownerPass: "1234",
            recoveryPin: "0000",
            expiryDate: "2099-12-31",
            active: true,
            isVIP: true,
            maxDevices: 999,
            activeDevices: new Array(),
            totalOrders: 0,
            paymentMode: "upi",
            upiId: "",
            paytmMid: "",
            cashfreeAppId: "",
            cashfreeSecret: "",
            rates: { ...DEFAULT_RATES }
        }
    }, null, 2));
}

function getShops() {
    const data = JSON.parse(fs.readFileSync(SHOPS_FILE));
    let changed = false;
    Object.values(data).forEach(s => {
        if (!s.publicKey) { s.publicKey = genSecretKey(); changed = true; }
        if (!s.referralCode) { s.referralCode = genRefCode(); changed = true; }
    });
    if (data["SHOP_101"]) {
        data["SHOP_101"].isVIP = true;
        data["SHOP_101"].maxDevices = 999;
        data["SHOP_101"].expiryDate = "2099-12-31";
        data["SHOP_101"].active = true;
    }
    if (changed) saveShops(data);
    return data;
}

function saveShops(data) {
    fs.writeFileSync(SHOPS_FILE, JSON.stringify(data, null, 2));
}

const loginAttempts = {};
function checkRateLimit(ip) {
    const now = Date.now();
    if (loginAttempts[ip] && loginAttempts[ip].count >= 5 && (now - loginAttempts[ip].time < 600000)) return false;
    return true;
}
function recordFailedAttempt(ip) {
    const now = Date.now();
    if (!loginAttempts[ip] || (now - loginAttempts[ip].time > 600000)) loginAttempts[ip] = { count: 1, time: now };
    else loginAttempts[ip].count++;
}

const upload = multer({ dest: 'uploads/' });

// 1. Customer Page: Lookup by Secret PublicKey (Hidden Shop ID)
app.get('/api/public-shop/:publicKey', (req, res) => {
    const shops = getShops();
    const key = (req.params.publicKey || "").trim();
    const shop = Object.values(shops).find(s => s.publicKey === key);
    if (!shop) return res.status(404).json({ success: false, message: "Invalid or Unauthorized QR Link!" });

    const today = new Date().toISOString().split('T').at(0);
    const isExpired = shop.isVIP ? false : (!shop.active || shop.expiryDate < today);

    res.json({
        success: true,
        publicKey: shop.publicKey,
        shopName: shop.shopName,
        address: shop.address,
        phone: shop.phone,
        isVIP: !!shop.isVIP,
        isExpired,
        paymentMode: shop.paymentMode || "upi",
        upiId: shop.upiId || "",
        rates: { ...DEFAULT_RATES, ...(shop.rates || {}) }
    });
});

// 2. Dukandar Self-Registration (No Free Trial + Secret PublicKey + Referral Link)
app.post('/api/shop-owner/register', (req, res) => {
    const { shopName, phone, address, ownerPass, recoveryPin, referralCode } = req.body;
    if (!shopName || !phone || !ownerPass || !recoveryPin) {
        return res.status(400).json({ success: false, message: "Sabhi fields bharna zaroori hai!" });
    }

    const shops = getShops();
    const plans = getPlans();
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const exists = Object.values(shops).find(s => s.phone && s.phone.endsWith(cleanPhone));
    if (exists) {
        return res.status(400).json({ success: false, message: `Is mobile number se pehle se Shop ID (${exists.shopId}) bani hui hai!` });
    }

    const nextNum = 101 + Object.keys(shops).length;
    const newShopId = `SHOP_${nextNum}`;

    // No Free Trial: Account starts as Expired until first joining/plan fee is paid
    const pendingDate = new Date();
    pendingDate.setDate(pendingDate.getDate() - 1);
    const expiryDate = pendingDate.toISOString().split('T').at(0);

    let validRefShopId = "";
    if (plans.referralEnabled && referralCode) {
        const cleanRef = referralCode.trim().toUpperCase();
        const refShop = Object.values(shops).find(s => s.referralCode === cleanRef);
        if (refShop) validRefShopId = refShop.shopId;
    }

    shops[newShopId] = {
        shopId: newShopId,
        publicKey: genSecretKey(),
        referralCode: genRefCode(),
        shopName: shopName.trim(),
        phone: cleanPhone,
        address: address || "",
        ownerPass: ownerPass.trim(),
        recoveryPin: recoveryPin.trim(),
        referredBy: validRefShopId,
        referralRewardPending: !!validRefShopId,
        referralCount: 0,
        expiryDate,
        active: true,
        isVIP: false,
        maxDevices: 2,
        activeDevices: new Array(),
        totalOrders: 0,
        paymentMode: "upi",
        upiId: "",
        paytmMid: "",
        cashfreeAppId: "",
        cashfreeSecret: "",
        rates: { ...DEFAULT_RATES }
    };

    saveShops(shops);
    const refNote = validRefShopId ? ` (Referral Linked: Joining fee jama hote hi dono ko +${plans.referralRewardDays} din extra milenge!)` : "";
    res.json({
        success: true,
        shopId: newShopId,
        expiryDate,
        message: `Registration Safal! Aapki Login Shop ID: ${newShopId} hai.${refNote} Ab login karke apna plan chunein.`
    });
});
// 3. Dukandar Login + 2-PC Device Limit Check
app.post('/api/shop-owner/login', (req, res) => {
    if (!checkRateLimit(req.ip)) return res.status(429).json({ success: false, message: "Zyada galat koshish! 10 minute baad try karein." });
    const { shopId, ownerPass, deviceId, deviceName } = req.body;
    const shops = getShops();
    const cleanId = (shopId || "").trim().toUpperCase();
    const shop = shops[cleanId];

    if (!shop || shop.ownerPass !== ownerPass) {
        recordFailedAttempt(req.ip);
        return res.status(401).json({ success: false, message: "Galat Shop ID ya Password!" });
    }

    let assignedPcNum = 1;
    if (deviceId) {
        shop.activeDevices = shop.activeDevices || new Array();
        const existingIdx = shop.activeDevices.findIndex(d => d.deviceId === deviceId);
        if (existingIdx !== -1) {
            assignedPcNum = shop.activeDevices.at(existingIdx).pcNum || (existingIdx + 1);
        } else {
            const limit = shop.isVIP ? 999 : (shop.maxDevices || 2);
            if (shop.activeDevices.length >= limit) {
                return res.status(403).json({
                    success: false,
                    limitReached: true,
                    maxDevices: limit,
                    activeDevices: shop.activeDevices,
                    message: `PC Limit (${limit}/${limit}) poori ho chuki hai! Kisi purane PC ko Logout karein ya Extra PC add karein.`
                });
            }
            assignedPcNum = shop.activeDevices.length + 1;
            shop.activeDevices.push({
                deviceId,
                pcNum: assignedPcNum,
                deviceName: deviceName || `Counter PC #${assignedPcNum}`,
                loginTime: new Date().toLocaleString()
            });
            saveShops(shops);
        }
    }

    const today = new Date().toISOString().split('T').at(0);
    const isExpired = shop.isVIP ? false : (!shop.active || shop.expiryDate < today);

    res.json({
        success: true,
        isExpired,
        assignedPcNum,
        plans: getPlans(),
        shop: { ...shop, rates: { ...DEFAULT_RATES, ...(shop.rates || {}) } }
    });
});

// 4. Remote PC Logout
app.post('/api/shop-owner/logout-device', (req, res) => {
    const { shopId, ownerPass, targetDeviceId } = req.body;
    const shops = getShops();
    const cleanId = (shopId || "").trim().toUpperCase();
    const shop = shops[cleanId];
    if (!shop || shop.ownerPass !== ownerPass) return res.status(401).json({ success: false, message: "Unauthorized!" });
    shop.activeDevices = (shop.activeDevices || new Array()).filter(d => d.deviceId !== targetDeviceId);
    saveShops(shops);
    io.to(cleanId).emit('force_logout_device', { deviceId: targetDeviceId });
    res.json({ success: true, message: "Purana PC logout kar diya gaya hai!" });
});

// 5. Forgot ID / Password (4-Digit Recovery PIN - 0 Cost)
app.post('/api/shop-owner/reset-password', (req, res) => {
    const { phone, recoveryPin, newPassword } = req.body;
    const shops = getShops();
    const cleanPhone = (phone || "").replace(/\D/g, '').slice(-10);
    const shop = Object.values(shops).find(s => s.phone && s.phone.endsWith(cleanPhone));

    if (!shop || shop.recoveryPin !== recoveryPin) {
        return res.status(400).json({ success: false, message: "Mobile Number ya 4-Digit Recovery PIN galat hai!" });
    }
    shop.ownerPass = newPassword.trim();
    saveShops(shops);
    res.json({ success: true, shopId: shop.shopId, message: `Password badal gaya hai! Aapki Login Shop ID: ${shop.shopId}` });
});

// 6. Dukandar Settings Update
app.post('/api/shop-owner/update-settings', (req, res) => {
    const { shopId, ownerPass, shopName, address, phone, rates, paymentMode, upiId, paytmMid, cashfreeAppId, cashfreeSecret } = req.body;
    const shops = getShops();
    const cleanId = (shopId || "").trim().toUpperCase();
    const shop = shops[cleanId];
    if (!shop || shop.ownerPass !== ownerPass) return res.status(401).json({ success: false, message: "Galat Password!" });

    if (shopName) shop.shopName = shopName;
    if (address !== undefined) shop.address = address;
    if (phone !== undefined) shop.phone = phone;
    if (rates) shop.rates = { ...DEFAULT_RATES, ...(shop.rates || {}), ...rates };
    if (paymentMode) shop.paymentMode = paymentMode;
    if (upiId !== undefined) shop.upiId = upiId.trim();
    if (paytmMid !== undefined) shop.paytmMid = paytmMid.trim();
    if (cashfreeAppId !== undefined) shop.cashfreeAppId = cashfreeAppId.trim();
    if (cashfreeSecret !== undefined) shop.cashfreeSecret = cashfreeSecret.trim();

    saveShops(shops);
    res.json({ success: true, message: "Sabhi Rates aur Payment Settings save ho gayi hain!" });
});

// 7. Paytm / UPI Verification by Secret PublicKey
app.get('/api/verify-upi/:publicKey/:orderId', async (req, res) => {
    const shops = getShops();
    const shop = Object.values(shops).find(s => s.publicKey === req.params.publicKey);
    if (!shop || !shop.paytmMid) return res.json({ status: 'NO_MID' });

    try {
        const payload = JSON.stringify({ MID: shop.paytmMid, ORDERID: req.params.orderId });
        const url = "https://" + "securegw.paytm.in/order/status?JsonData=" + encodeURIComponent(payload);
        const response = await axios.get(url);
        res.json({ status: response.data.STATUS || 'PENDING' });
    } catch (e) {
        res.json({ status: 'ERROR' });
    }
});

// 8. Plans & One-Time 2-Week Referral Reward Logic
app.get('/api/plans', (req, res) => {
    res.json({ success: true, plans: getPlans() });
});

app.post('/api/admin/save-plans', (req, res) => {
    if (req.body.password !== SUPER_ADMIN_PASSWORD) return res.status(401).json({ success: false, message: "Galat Super Admin Password!" });
    const updated = {
        weeklyPrice: Number(req.body.weeklyPrice) || 49,
        monthlyPrice: Number(req.body.monthlyPrice) || 299,
        yearlyPrice: Number(req.body.yearlyPrice) || 2499,
        extraPcPrice: Number(req.body.extraPcPrice) || 99,
        referralEnabled: req.body.referralEnabled !== false,
        referralRewardDays: Number(req.body.referralRewardDays) || 14,
        adminUpiId: (req.body.adminUpiId || "").trim(),
        adminPaytmMid: (req.body.adminPaytmMid || "").trim()
    };
    savePlans(updated);
    res.json({ success: true, message: "Sabhi Plan Prices aur Referral Settings save ho gayi!" });
});

function applyOneTimeReferralReward(shops, shopId) {
    const plans = getPlans();
    const shop = shops[shopId];
    if (!plans.referralEnabled || !shop || !shop.referralRewardPending) return;

    const bonusDays = Number(plans.referralRewardDays || 14);
    if (bonusDays > 0) {
        const jExp = new Date(shop.expiryDate);
        jExp.setDate(jExp.getDate() + bonusDays);
        shop.expiryDate = jExp.toISOString().split('T').at(0);

        const refId = shop.referredBy;
        if (refId && shops[refId]) {
            shops[refId].referralCount = (shops[refId].referralCount || 0) + 1;
            if (!shops[refId].isVIP) {
                const rToday = new Date();
                const rCur = new Date(shops[refId].expiryDate);
                const rBase = rCur > rToday ? rCur : rToday;
                rBase.setDate(rBase.getDate() + bonusDays);
                shops[refId].expiryDate = rBase.toISOString().split('T').at(0);
            }
        }
    }
    shop.referralRewardPending = false;
}

app.post('/api/shop-owner/activate-plan', async (req, res) => {
    const { shopId, ownerPass, planType, orderId } = req.body;
    const shops = getShops();
    const plans = getPlans();
    const cleanId = (shopId || "").trim().toUpperCase();
    const shop = shops[cleanId];
    if (!shop || shop.ownerPass !== ownerPass) return res.status(401).json({ success: false, message: "Unauthorized!" });

    if (plans.adminPaytmMid && orderId) {
        try {
            const payload = JSON.stringify({ MID: plans.adminPaytmMid, ORDERID: orderId });
            const url = "https://" + "securegw.paytm.in/order/status?JsonData=" + encodeURIComponent(payload);
            const r = await axios.get(url);
            if (r.data.STATUS !== 'TXN_SUCCESS') return res.json({ success: false, pending: true, message: "Payment abhi pending hai..." });
        } catch (e) {
            return res.json({ success: false, pending: true, message: "Payment verify ho raha hai..." });
        }
    }

    if (planType === 'extra_pc') {
        shop.maxDevices = (shop.maxDevices || 2) + 1;
        saveShops(shops);
        return res.json({ success: true, message: `1 Extra PC Add-on active ho gaya! Total PC Limit: ${shop.maxDevices}` });
    }

    const daysMap = { weekly: 7, monthly: 30, yearly: 365 };
    const addDays = daysMap[planType] || 7;
    const today = new Date();
    const curExp = new Date(shop.expiryDate);
    const base = curExp > today ? curExp : today;
    base.setDate(base.getDate() + addDays);
    shop.expiryDate = base.toISOString().split('T').at(0);
    shop.active = true;

    applyOneTimeReferralReward(shops, cleanId);
    saveShops(shops);
    res.json({ success: true, message: `Plan Active ho gaya! Nayi Expiry Date: ${shop.expiryDate}` });
});

// 9. Super Admin APIs
app.post('/api/admin/shops', (req, res) => {
    if (!checkRateLimit(req.ip)) return res.status(429).json({ success: false, message: "Blocked temporarily!" });
    if (req.body.password !== SUPER_ADMIN_PASSWORD) {
        recordFailedAttempt(req.ip);
        return res.status(401).json({ success: false, message: "Galat Super Admin Password!" });
    }
    res.json({ success: true, shops: getShops(), plans: getPlans(), defaultRates: DEFAULT_RATES });
});

app.post('/api/admin/save-shop', (req, res) => {
    const { password, shopId, shopName, address, phone, ownerPass, recoveryPin, expiryDate, active, isVIP, maxDevices, rates } = req.body;
    if (password !== SUPER_ADMIN_PASSWORD) return res.status(401).json({ success: false, message: "Galat Super Admin Password!" });
    const shops = getShops();
    const cleanId = shopId.trim().toUpperCase();
    const existing = shops[cleanId] || {};
    const vipStatus = cleanId === "SHOP_101" ? true : !!isVIP;

    shops[cleanId] = {
        ...existing,
        shopId: cleanId,
        publicKey: existing.publicKey || genSecretKey(),
        referralCode: existing.referralCode || genRefCode(),
        shopName,
        address: address || "",
        phone: phone || "",
        ownerPass: ownerPass || existing.ownerPass || "1234",
        recoveryPin: recoveryPin || existing.recoveryPin || "1234",
        expiryDate: vipStatus ? "2099-12-31" : (expiryDate || "2026-12-31"),
        active: vipStatus ? true : (active !== false),
        isVIP: vipStatus,
        maxDevices: vipStatus ? 999 : (parseInt(maxDevices) || existing.maxDevices || 2),
        activeDevices: existing.activeDevices || new Array(),
        totalOrders: existing.totalOrders || 0,
        rates: rates ? { ...DEFAULT_RATES, ...(existing.rates || {}), ...rates } : (existing.rates || { ...DEFAULT_RATES })
    };

    const todayStr = new Date().toISOString().split('T').at(0);
    if (!vipStatus && shops[cleanId].expiryDate >= todayStr) {
        applyOneTimeReferralReward(shops, cleanId);
    }

    saveShops(shops);
    res.json({ success: true, message: `${shopName} (${cleanId}) update ho gaya!` });
});

// PDF Merge & Print Order (Uses Secret PublicKey + PC Counter ID)
async function mergeFilesToPDF(files) {
    const mergedPdf = await PDFDocument.create();
    const A4_WIDTH = 595.28, A4_HEIGHT = 841.89;

    for (const file of files) {
        const fileBytes = fs.readFileSync(file.path);
        if (file.mimetype === 'application/pdf') {
            const pdf = await PDFDocument.load(fileBytes, { ignoreEncryption: true });
            const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
            copiedPages.forEach((page) => mergedPdf.addPage(page));
        } else if (file.mimetype.startsWith('image/')) {
            const image = file.mimetype === 'image/png'
                ? await mergedPdf.embedPng(fileBytes)
                : await mergedPdf.embedJpg(fileBytes);
            const page = mergedPdf.addPage([A4_WIDTH, A4_HEIGHT]);
            const scale = Math.min((A4_WIDTH - 40) / image.width, (A4_HEIGHT - 40) / image.height);
            const drawW = image.width * scale, drawH = image.height * scale;
            page.drawImage(image, { x: (A4_WIDTH - drawW) / 2, y: (A4_HEIGHT - drawH) / 2, width: drawW, height: drawH });
        }
    }
    return mergedPdf;
}

app.post('/api/print-order', upload.array('files', 30), async (req, res) => {
    try {
        const { publicKey, pcId, printType, copies } = req.body;
        const shops = getShops();
        const shop = Object.values(shops).find(s => s.publicKey === publicKey);

        if (!shop) return res.status(404).json({ success: false, message: "Invalid or Unauthorized Shop Link!" });

        const today = new Date().toISOString().split('T').at(0);
        if (!shop.isVIP && (!shop.active || shop.expiryDate < today)) {
            return res.status(403).json({ success: false, message: "Subscription Expired!" });
        }

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "Koi file nahi mili." });
        }

        const mergedDoc = await mergeFilesToPDF(req.files);
        const finalFileName = `final_${shop.shopId}_${Date.now()}.pdf`;
        const finalPath = `uploads/${finalFileName}`;
        fs.writeFileSync(finalPath, await mergedDoc.save());

        req.files.forEach(f => { if (fs.existsSync(f.path)) fs.unlinkSync(f.path); });

        setTimeout(() => {
            if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
        }, 120000);

        shops[shop.shopId].totalOrders = (shops[shop.shopId].totalOrders || 0) + 1;
        saveShops(shops);

        const hostUrl = req.get('host').includes('localhost') ? `http://${req.get('host')}` : `https://${req.get('host')}`;
        const targetRoom = pcId ? `${shop.shopId}_PC${pcId}` : shop.shopId;
        io.to(targetRoom).emit('new_print_job', {
            fileUrl: `${hostUrl}/uploads/${finalFileName}`,
            printType: printType,
            copies: parseInt(copies) || 1
        });

        res.json({ success: true, message: `Order (${shop.shopName} - Counter #${pcId || 1}) ke printer par bhej diya gaya hai!` });
    } catch (err) {
        console.error(err);
        res.status(500).json({ success: false, message: "File process karne mein error aaya." });
    }
});

app.use('/uploads', express.static('uploads'));
app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));
app.get('/admin', (req, res) => res.sendFile(__dirname + '/admin.html'));
app.get('/shop-panel', (req, res) => res.sendFile(__dirname + '/shop-panel.html'));

io.on('connection', (socket) => {
    socket.on('register_shop', (roomId) => socket.join(roomId));
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`AutoPrint Pro Server chalu port ${PORT} par`));

const express = require('express');
const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const fs = require('fs');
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

const SHOPS_FILE = 'shops.json';
if (!fs.existsSync(SHOPS_FILE)) {
    fs.writeFileSync(SHOPS_FILE, JSON.stringify({
        "SHOP_101": {
            shopId: "SHOP_101",
            shopName: "Tanisha Cyber Cafe (Self Print Service)",
            address: "Gali No 5, T Point, Satguru Enclave, Gurgaon",
            phone: "7357900373",
            ownerPass: "1234",
            recoveryPin: "0000",
            expiryDate: "2099-12-31",
            active: true,
            isVIP: true,
            maxDevices: 999,
            activeDevices: [],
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
    if (data["SHOP_101"]) {
        data["SHOP_101"].isVIP = true;
        data["SHOP_101"].maxDevices = 999;
        data["SHOP_101"].expiryDate = "2099-12-31";
        data["SHOP_101"].active = true;
    }
    return data;
}

function saveShops(data) {
    fs.writeFileSync(SHOPS_FILE, JSON.stringify(data, null, 2));
}

// Brute-Force Protection (5 galat password par 10 min block)
const loginAttempts = {};
function checkRateLimit(ip) {
    const now = Date.now();
    if (loginAttempts[ip] && loginAttempts[ip].count >= 5 && (now - loginAttempts[ip].time < 600000)) {
        return false;
    }
    return true;
}
function recordFailedAttempt(ip) {
    const now = Date.now();
    if (!loginAttempts[ip] || (now - loginAttempts[ip].time > 600000)) {
        loginAttempts[ip] = { count: 1, time: now };
    } else {
        loginAttempts[ip].count++;
    }
}

const upload = multer({ dest: 'uploads/' });

// 1. Customer Page: Shop Info + Rates + Payment Config
app.get('/api/shop/:shopId', (req, res) => {
    const shops = getShops();
    const shop = shops[req.params.shopId.toUpperCase()];
    if (!shop) return res.status(404).json({ success: false, message: "Invalid Shop ID!" });

    const today = new Date().toISOString().split('T')[0];
    const isExpired = shop.isVIP ? false : (!shop.active || shop.expiryDate < today);

    res.json({
        success: true,
        shopId: shop.shopId,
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

// 2. Dukandar Self-Registration (New Paid Account)
app.post('/api/shop-owner/register', (req, res) => {
    const { shopName, phone, address, ownerPass, recoveryPin } = req.body;
    if (!shopName || !phone || !ownerPass || !recoveryPin) {
        return res.status(400).json({ success: false, message: "Sabhi fields bharna zaroori hai!" });
    }

    const shops = getShops();
    const cleanPhone = phone.replace(/\D/g, '').slice(-10);
    const exists = Object.values(shops).find(s => s.phone && s.phone.endsWith(cleanPhone));
    if (exists) {
        return res.status(400).json({ success: false, message: `Is mobile number se pehle se Shop ID (${exists.shopId}) bani hui hai!` });
    }

    const nextNum = 101 + Object.keys(shops).length;
    const newShopId = `SHOP_${nextNum}`;

    const trialDate = new Date();
    trialDate.setDate(trialDate.getDate() + 7);
    const expiryDate = trialDate.toISOString().split('T')[0];

    shops[newShopId] = {
        shopId: newShopId,
        shopName: shopName.trim(),
        phone: cleanPhone,
        address: address || "",
        ownerPass: ownerPass.trim(),
        recoveryPin: recoveryPin.trim(),
        expiryDate,
        active: true,
        isVIP: false,
        maxDevices: 2,
        activeDevices: [],
        totalOrders: 0,
        paymentMode: "upi",
        upiId: "",
        paytmMid: "",
        cashfreeAppId: "",
        cashfreeSecret: "",
        rates: { ...DEFAULT_RATES }
    };

    saveShops(shops);
    res.json({ success: true, shopId: newShopId, expiryDate, message: `Registration Safal! Aapki Shop ID: ${newShopId} hai (7-Day Free Trial Active).` });
});

// 3. Dukandar Login + 2-PC Device Limit Check
app.post('/api/shop-owner/login', (req, res) => {
    if (!checkRateLimit(req.ip)) {
        return res.status(429).json({ success: false, message: "Zyada galat koshish! 10 minute baad try karein." });
    }
    const { shopId, ownerPass, deviceId, deviceName } = req.body;
    const shops = getShops();
    const cleanId = (shopId || "").trim().toUpperCase();
    const shop = shops[cleanId];

    if (!shop || shop.ownerPass !== ownerPass) {
        recordFailedAttempt(req.ip);
        return res.status(401).json({ success: false, message: "Galat Shop ID ya Password!" });
    }

    if (deviceId && !shop.isVIP) {
        shop.activeDevices = shop.activeDevices || [];
        const alreadyLogged = shop.activeDevices.find(d => d.deviceId === deviceId);
        if (!alreadyLogged) {
            const limit = shop.maxDevices || 2;
            if (shop.activeDevices.length >= limit) {
                return res.status(403).json({
                    success: false,
                    limitReached: true,
                    maxDevices: limit,
                    activeDevices: shop.activeDevices,
                    message: `PC Limit (${limit}/${limit}) poori ho chuki hai! Kisi purane PC ko Logout karein ya Extra PC add karein.`
                });
            }
            shop.activeDevices.push({
                deviceId,
                deviceName: deviceName || "Windows PC",
                loginTime: new Date().toLocaleString()
            });
            saveShops(shops);
        }
    }

    const today = new Date().toISOString().split('T')[0];
    const isExpired = shop.isVIP ? false : (!shop.active || shop.expiryDate < today);

    res.json({
        success: true,
        isExpired,
        shop: { ...shop, rates: { ...DEFAULT_RATES, ...(shop.rates || {}) } }
    });
});

// 4. Remote PC Logout
app.post('/api/shop-owner/logout-device', (req, res) => {
    const { shopId, ownerPass, targetDeviceId } = req.body;
    const shops = getShops();
    const cleanId = (shopId || "").trim().toUpperCase();
    const shop = shops[cleanId];
    if (!shop || shop.ownerPass !== ownerPass) {
        return res.status(401).json({ success: false, message: "Unauthorized!" });
    }
    shop.activeDevices = (shop.activeDevices || []).filter(d => d.deviceId !== targetDeviceId);
    saveShops(shops);
    io.to(cleanId).emit('force_logout_device', { deviceId: targetDeviceId });
    res.json({ success: true, message: "Purana PC logout kar diya gaya hai! Ab aap is PC par login kar sakte hain." });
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
    res.json({ success: true, shopId: shop.shopId, message: `Password badal gaya hai! Aapki Shop ID: ${shop.shopId}` });
});

// 6. Dukandar Settings Update (Rates + Payment Details)
app.post('/api/shop-owner/update-settings', (req, res) => {
    const { shopId, ownerPass, shopName, address, phone, rates, paymentMode, upiId, paytmMid, cashfreeAppId, cashfreeSecret } = req.body;
    const shops = getShops();
    const cleanId = (shopId || "").trim().toUpperCase();
    const shop = shops[cleanId];
    if (!shop || shop.ownerPass !== ownerPass) {
        return res.status(401).json({ success: false, message: "Galat Password!" });
    }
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

// 7. Paytm / UPI Payment Status Verification API
app.get('/api/verify-upi/:shopId/:orderId', async (req, res) => {
    const shops = getShops();
    const shop = shops[req.params.shopId.toUpperCase()];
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

// 8. Super Admin APIs (Sabhi shops, VIP toggle, Password view/reset, Extra PC, Rates)
app.post('/api/admin/shops', (req, res) => {
    if (!checkRateLimit(req.ip)) return res.status(429).json({ success: false, message: "Blocked temporarily!" });
    if (req.body.password !== SUPER_ADMIN_PASSWORD) {
        recordFailedAttempt(req.ip);
        return res.status(401).json({ success: false, message: "Galat Super Admin Password!" });
    }
    res.json({ success: true, shops: getShops(), defaultRates: DEFAULT_RATES });
});

app.post('/api/admin/save-shop', (req, res) => {
    const { password, shopId, shopName, address, phone, ownerPass, recoveryPin, expiryDate, active, isVIP, maxDevices, rates } = req.body;
    if (password !== SUPER_ADMIN_PASSWORD) {
        return res.status(401).json({ success: false, message: "Galat Super Admin Password!" });
    }
    const shops = getShops();
    const cleanId = shopId.trim().toUpperCase();
    const existing = shops[cleanId] || {};
    const vipStatus = cleanId === "SHOP_101" ? true : !!isVIP;

    shops[cleanId] = {
        ...existing,
        shopId: cleanId,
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

    saveShops(shops);
    res.json({ success: true, message: `${shopName} (${cleanId}) update ho gaya!` });
});

// PDF Merge & Print Order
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
        const { shopId, printType, copies } = req.body;
        const shops = getShops();
        const shop = shops[shopId];

        if (!shop) return res.status(404).json({ success: false, message: "Invalid Shop ID!" });

        const today = new Date().toISOString().split('T').at(0);
        if (!shop.isVIP && (!shop.active || shop.expiryDate < today)) {
            return res.status(403).json({ success: false, message: "Subscription Expired!" });
        }

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "Koi file nahi mili." });
        }

        const mergedDoc = await mergeFilesToPDF(req.files);
        const finalFileName = `final_${shopId}_${Date.now()}.pdf`;
        const finalPath = `uploads/${finalFileName}`;
        fs.writeFileSync(finalPath, await mergedDoc.save());

        req.files.forEach(f => { if (fs.existsSync(f.path)) fs.unlinkSync(f.path); });

        setTimeout(() => {
            if (fs.existsSync(finalPath)) fs.unlinkSync(finalPath);
        }, 120000);

        shops[shopId].totalOrders = (shops[shopId].totalOrders || 0) + 1;
        saveShops(shops);

        const hostUrl = req.get('host').includes('localhost') ? `http://${req.get('host')}` : `https://${req.get('host')}`;
        io.to(shopId).emit('new_print_job', {
            fileUrl: `${hostUrl}/uploads/${finalFileName}`,
            printType: printType,
            copies: parseInt(copies) || 1
        });

        res.json({ success: true, message: `Order (${shop.shopName}) ke printer par bhej diya gaya hai!` });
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
    socket.on('register_shop', (shopId) => socket.join(shopId));
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`AutoPrint Pro Server chalu port ${PORT} par`));

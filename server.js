const express = require('express');
const multer = require('multer');
const { PDFDocument } = require('pdf-lib');
const fs = require('fs');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const SUPER_ADMIN_PASSWORD = process.env.ADMIN_PASS || "admin123";

if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');

// Multi-Shop Database File
const SHOPS_FILE = 'shops.json';
if (!fs.existsSync(SHOPS_FILE)) {
    fs.writeFileSync(SHOPS_FILE, JSON.stringify({
        "SHOP_101": {
            shopId: "SHOP_101",
            shopName: "Tanisha Cyber Cafe (Self Print Service)",
            address: "Gali No 5, T Point, Satguru Enclave, Gurgaon",
            phone: "+91 7357900373",
            ownerPass: "1234",
            expiryDate: "2099-12-31",
            active: true,
            totalOrders: 0
        }
    }, null, 2));
}

function getShops() {
    return JSON.parse(fs.readFileSync(SHOPS_FILE));
}

function saveShops(data) {
    fs.writeFileSync(SHOPS_FILE, JSON.stringify(data, null, 2));
}

const upload = multer({ dest: 'uploads/' });

// 1. Kisi bhi Shop ki Details aur Validity Check karne ke liye API
app.get('/api/shop/:shopId', (req, res) => {
    const shops = getShops();
    const shop = shops[req.params.shopId];
    if (!shop) {
        return res.status(404).json({ success: false, message: "Yeh Shop ID maujood nahi hai!" });
    }
    const today = new Date().toISOString().split('T')[0];
    const isExpired = !shop.active || (shop.expiryDate < today);

    res.json({
        success: true,
        shopId: shop.shopId,
        shopName: shop.shopName,
        address: shop.address,
        phone: shop.phone,
        expiryDate: shop.expiryDate,
        isExpired: isExpired
    });
});

// 2. Super Admin ke liye: Sabhi Shops ki List dekhna
app.post('/api/admin/shops', (req, res) => {
    if (req.body.password !== SUPER_ADMIN_PASSWORD) {
        return res.status(401).json({ success: false, message: "Galat Super Admin Password!" });
    }
    res.json({ success: true, shops: getShops() });
});

// 3. Super Admin ke liye: Nayi Shop jodhna ya Validity (Recharge) badhana
app.post('/api/admin/save-shop', (req, res) => {
    const { password, shopId, shopName, address, phone, ownerPass, expiryDate, active } = req.body;
    if (password !== SUPER_ADMIN_PASSWORD) {
        return res.status(401).json({ success: false, message: "Galat Super Admin Password!" });
    }
    if (!shopId || !shopName) {
        return res.status(400).json({ success: false, message: "Shop ID aur Shop Name zaroori hain!" });
    }

    const shops = getShops();
    const cleanId = shopId.trim().toUpperCase();
    const existingOrders = shops[cleanId] ? shops[cleanId].totalOrders : 0;

    shops[cleanId] = {
        shopId: cleanId,
        shopName,
        address: address || "",
        phone: phone || "",
        ownerPass: ownerPass || "1234",
        expiryDate: expiryDate || "2026-12-31",
        active: active !== false,
        totalOrders: existingOrders
    };

    saveShops(shops);
    res.json({ success: true, message: `${shopName} (${cleanId}) save ho gaya!` });
});

async function mergeFilesToPDF(files) {
    const mergedPdf = await PDFDocument.create();
    const A4_WIDTH = 595.28;
    const A4_HEIGHT = 841.89;
    const MARGIN = 20;

    for (const file of files) {
        const fileBytes = fs.readFileSync(file.path);

        if (file.mimetype === 'application/pdf') {
            const pdf = await PDFDocument.load(fileBytes, { ignoreEncryption: true });
            const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
            copiedPages.forEach((page) => mergedPdf.addPage(page));
        } else if (file.mimetype === 'image/jpeg' || file.mimetype === 'image/jpg' || file.mimetype === 'image/png') {
            const image = file.mimetype === 'image/png'
                ? await mergedPdf.embedPng(fileBytes)
                : await mergedPdf.embedJpg(fileBytes);

            const page = mergedPdf.addPage([A4_WIDTH, A4_HEIGHT]);
            const maxW = A4_WIDTH - (MARGIN * 2);
            const maxH = A4_HEIGHT - (MARGIN * 2);
            const scale = Math.min(maxW / image.width, maxH / image.height);

            const drawW = image.width * scale;
            const drawH = image.height * scale;
            const x = (A4_WIDTH - drawW) / 2;
            const y = (A4_HEIGHT - drawH) / 2;

            page.drawImage(image, { x, y, width: drawW, height: drawH });
        }
    }
    return mergedPdf;
}

app.post('/api/print-order', upload.array('files', 30), async (req, res) => {
    try {
        const { shopId, printType, copies } = req.body;
        const shops = getShops();
        const shop = shops[shopId];

        if (!shop) {
            return res.status(404).json({ success: false, message: "Invalid Shop ID!" });
        }

        const today = new Date().toISOString().split('T')[0];
        if (!shop.active || shop.expiryDate < today) {
            return res.status(403).json({ success: false, message: "Is dukaan ka AutoPrint plan samapt (Expired) ho gaya hai!" });
        }

        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "Koi file nahi mili." });
        }

        const mergedDoc = await mergeFilesToPDF(req.files);
        const finalFileName = `final_${shopId}_${Date.now()}.pdf`;
        const finalPath = `uploads/${finalFileName}`;
        fs.writeFileSync(finalPath, await mergedDoc.save());

        req.files.forEach(f => { if (fs.existsSync(f.path)) fs.unlinkSync(f.path); });

        shops[shopId].totalOrders = (shops[shopId].totalOrders || 0) + 1;
        saveShops(shops);

        const hostUrl = req.get('host').includes('localhost')
            ? `http://${req.get('host')}`
            : `https://${req.get('host')}`;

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

io.on('connection', (socket) => {
    socket.on('register_shop', (shopId) => socket.join(shopId));
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Multi-Shop Server chalu ho gaya port ${PORT} par`));

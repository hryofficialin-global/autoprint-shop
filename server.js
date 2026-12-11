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

// यहाँ अपना एडमिन पासवर्ड सेट करें
const ADMIN_PASSWORD = process.env.ADMIN_PASS || "Narender@7357";

if (!fs.existsSync('uploads')) fs.mkdirSync('uploads');

const RATES_FILE = 'rates.json';
if (!fs.existsSync(RATES_FILE)) {
    fs.writeFileSync(RATES_FILE, JSON.stringify({
        shopName: "My AutoPrint Shop",
        singleBW: 5, singleColor: 10,
        duplexBW: 10, duplexColor: 15,
        bookletBW: 10, bookletColor: 15
    }));
}

const upload = multer({ dest: 'uploads/' });

app.get('/api/rates', (req, res) => {
    res.json(JSON.parse(fs.readFileSync(RATES_FILE)));
});

// पासवर्ड प्रोटेक्शन के साथ रेट अपडेट रूट
app.post('/api/rates', (req, res) => {
    const { password, ...newRates } = req.body;

    if (password !== ADMIN_PASSWORD) {
        return res.status(401).json({ success: false, message: "Galat Password! Rate change nahi hue." });
    }

    fs.writeFileSync(RATES_FILE, JSON.stringify(newRates));
    res.json({ success: true, message: "Naye rates save ho gaye!" });
});

async function createBookletPDF(inputPath, outputPath) {
    const existingPdfBytes = fs.readFileSync(inputPath);
    const srcDoc = await PDFDocument.load(existingPdfBytes);
    const outDoc = await PDFDocument.create();

    let totalPages = srcDoc.getPageCount();
    while (totalPages % 4 !== 0) {
        srcDoc.addPage();
        totalPages++;
    }

    let left = totalPages - 1;
    let right = 0;

    while (left > right) {
        const frontPage = outDoc.addPage([842, 595]);
        const [pLeft1] = await outDoc.embedPdf(srcDoc, [left]);
        const [pRight1] = await outDoc.embedPdf(srcDoc, [right]);
        frontPage.drawPage(pLeft1, { x: 0, y: 0, width: 421, height: 595 });
        frontPage.drawPage(pRight1, { x: 421, y: 0, width: 421, height: 595 });
        left--; right++;

        const backPage = outDoc.addPage([842, 595]);
        const [pLeft2] = await outDoc.embedPdf(srcDoc, [right]);
        const [pRight2] = await outDoc.embedPdf(srcDoc, [left]);
        backPage.drawPage(pLeft2, { x: 0, y: 0, width: 421, height: 595 });
        backPage.drawPage(pRight2, { x: 421, y: 0, width: 421, height: 595 });
        left--; right++;
    }

    fs.writeFileSync(outputPath, await outDoc.save());
}

app.post('/api/print-order', upload.single('file'), async (req, res) => {
    try {
        const { shopId, printType, copies } = req.body;
        const inputPath = req.file.path;
        const finalFileName = `final_${Date.now()}.pdf`;
        const finalPath = `uploads/${finalFileName}`;

        if (printType === 'booklet') {
            await createBookletPDF(inputPath, finalPath);
        } else {
            fs.copyFileSync(inputPath, finalPath);
        }
        fs.unlinkSync(inputPath);

        const hostUrl = req.get('host').includes('localhost')
            ? `http://${req.get('host')}`
            : `https://${req.get('host')}`;

        io.to(shopId).emit('new_print_job', {
            fileUrl: `${hostUrl}/uploads/${finalFileName}`,
            printType: printType,
            copies: parseInt(copies) || 1
        });

        res.json({ success: true, message: "Order mil gaya! Print command printer ko bhej di gayi hai." });
    } catch (err) {
        res.status(500).json({ success: false, message: "Error aaya." });
    }
});

app.use('/uploads', express.static('uploads'));
app.get('/', (req, res) => res.sendFile(__dirname + '/index.html'));
app.get('/admin', (req, res) => res.sendFile(__dirname + '/admin.html'));

io.on('connection', (socket) => {
    socket.on('register_shop', (shopId) => socket.join(shopId));
});

const PORT = process.env.PORT || 5000;
server.listen(PORT, () => console.log(`Server chalu ho gaya port ${PORT} par`));

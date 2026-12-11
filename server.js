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

const ADMIN_PASSWORD = process.env.ADMIN_PASS;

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

app.post('/api/rates', (req, res) => {
    const { password, ...newRates } = req.body;
    if (password !== ADMIN_PASSWORD) {
        return res.status(401).json({ success: false, message: "Galat Password! Rate change nahi hue." });
    }
    fs.writeFileSync(RATES_FILE, JSON.stringify(newRates));
    res.json({ success: true, message: "Naye rates save ho gaye!" });
});

async function mergePDFs(filePaths) {
    const mergedPdf = await PDFDocument.create();
    for (const filePath of filePaths) {
        const pdfBytes = fs.readFileSync(filePath);
        const pdf = await PDFDocument.load(pdfBytes);
        const copiedPages = await mergedPdf.copyPages(pdf, pdf.getPageIndices());
        copiedPages.forEach((page) => mergedPdf.addPage(page));
    }
    return mergedPdf;
}

async function createBookletFromDoc(srcDoc, outputPath) {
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

app.post('/api/print-order', upload.array('files', 20), async (req, res) => {
    try {
        const { shopId, printType, copies } = req.body;
        if (!req.files || req.files.length === 0) {
            return res.status(400).json({ success: false, message: "Koi PDF file nahi mili." });
        }

        const filePaths = req.files.map(f => f.path);
        const mergedDoc = await mergePDFs(filePaths);

        const finalFileName = `final_${Date.now()}.pdf`;
        const finalPath = `uploads/${finalFileName}`;

        if (printType === 'booklet') {
            await createBookletFromDoc(mergedDoc, finalPath);
        } else {
            fs.writeFileSync(finalPath, await mergedDoc.save());
        }

        filePaths.forEach(p => { if (fs.existsSync(p)) fs.unlinkSync(p); });

        const hostUrl = req.get('host').includes('localhost')
            ? `http://${req.get('host')}`
            : `https://${req.get('host')}`;

        io.to(shopId).emit('new_print_job', {
            fileUrl: `${hostUrl}/uploads/${finalFileName}`,
            printType: printType,
            copies: parseInt(copies) || 1
        });

        res.json({ success: true, message: "Order mil gaya! Sabhi PDF ek sath print ke liye bhej di gayi hain." });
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

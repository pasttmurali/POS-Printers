# Printing Shop POS

Printing shop-க்கான billing system. Internet தேவையில்லை; எல்லா data-வும் இந்த computer-லேயே இருக்கும்.

## தொடங்குவது

1. `start.bat`-ஐ double-click செய்யவும். Browser-ல் http://localhost:4000 திறக்கும்.
2. முதல் தடவை shop name, username, password கொடுத்து admin login உருவாக்கவும்.
3. **Products**-ல் உங்கள் விலைகளை மாற்றவும். இப்போது இருப்பவை sample விலைகள் மட்டுமே.
4. **Stock**-ல் கையிருப்பை "Add or remove" மூலம் சேர்க்கவும்.
5. **Settings**-ல் address, phone, bill paper (80mm அல்லது A4) அமைக்கவும்.

வேலை முடியும் வரை `start.bat`-இன் கருப்பு window-ஐ மூட வேண்டாம். Node.js 24 அல்லது அதற்கு மேல் தேவை.

## Printing மற்றும் Shop items

- New bill-ல் மேலே **Printing | Shop items** என்று இரண்டு பகுதி. ஒவ்வொன்றுக்கும் தனி category-கள். Search செய்தால் இரண்டிலும் தேடும்.
- Category எந்தப் பகுதி என்பதை Edit categories-ல் மாற்றலாம்.
- **Combo:** புத்தகம், sticker, bookmark போன்ற வேலையின் பாகங்களை (print, cutting...) ஒரே தடவையில் bill-ல் சேர்க்கும். Products > Combos-ல் உருவாக்கவும். Bill-ல் ஒவ்வொரு பாகத்தின் எண்ணிக்கை, விலையையும் மாற்றலாம்.

## Barcode scanner, புத்தகங்கள், பேனைகள்

- USB அல்லது Bluetooth scanner எதுவும் வேலை செய்யும்: keyboard mode-ல், code-க்குப் பிறகு Enter அனுப்பும்படி இருக்க வேண்டும் (பெரும்பாலும் அப்படியே வரும்).
- **Scanner இல்லாதபோது:** இடது பக்கம் கீழே Camera scan. Laptop camera முன் barcode-ஐ சிவப்புப் பெட்டி நிறையும் அளவுக்குக் கிட்டே பிடிக்கவும். Scanner வாங்கியதும்
  USB-ல் குத்தினால் போதும்; எதையும் மாற்ற வேண்டாம். Camera படிக்கும் library: zxing-wasm 3.1.9 (`public\zxing`).
- **Bill:** New bill-ல் scan செய்தால் item சேரும். மீண்டும் scan செய்தால் ஒன்று கூடும். 12 வேண்டுமானால் `12*` type செய்து scan செய்யவும்.
- **புதிய item:** தெரியாத barcode-ஐ scan செய்தால் admin-க்கு "New item" திறக்கும்.
- **சரக்கு வரும்போது:** Receive goods-ல் scan செய்து எண்ணிக்கை, cost, விலை போடவும்.
- **Barcode இல்லாத items:** Products > Print stickers. பெயரைத் தேடி, எத்தனை sticker என்று போட்டு Print செய்யவும். Barcode தானாக உருவாகும்.
  Print window-ல் Scale 100, Margins None என்று வைக்கவும். முதலில் சாதாரண paper-ல் ஒரு தடவை print செய்து இடம் சரியா என்று பார்க்கவும்.
- **Return:** Bills-ல் bill-ஐத் திறந்து Return items. திரும்பும் எண்ணிக்கையைப் போட்டால் கொடுக்க வேண்டிய பணம் தெரியும். Admin மட்டும் செய்யலாம்.
- **நிறைய items:** Products > Import from Excel. Columns: Barcode, Name, Category, Selling price, Cost price, Stock.

## Backup

- ஏதாவது மாறிய 2 நிமிடத்துக்குள் `data\backups`-லும், Google Drive-ல் `POS Backup` folder-லும் தானாக backup ஆகும் (கடைசி 30 நாட்கள்).
- Google Drive-க்கு: Google Drive for desktop-ஐ இந்த computer-ல் install செய்து login செய்யவும். POS தானாகக் கண்டுபிடிக்கும்.
- Settings > Backup-ல் கடைசியாக copy ஆன நேரத்தைப் பார்க்கலாம்.
- Restore: POS-ஐ மூடி, `data` folder-ல் உள்ள `pos.db`, `pos.db-wal`, `pos.db-shm` files-ஐ வேறு இடத்துக்கு நகர்த்தி,
  backup file-ஐ `data\pos.db` என்ற பெயரில் வைத்து மீண்டும் தொடங்கவும்.

## வேறு computer அல்லது phone-ல் பயன்படுத்த

பாதுகாப்புக்காக இந்த computer மட்டுமே இணைய முடியும். அதே Wi-Fi-ல் மற்றவையும் இணைய, `start.bat`-ல்
`node server.js` வரிக்கு முன் `set HOST=0.0.0.0` சேர்க்கவும். பிறகு மற்ற device-ல் `http://<இந்த computer-இன் IP>:4000` திறக்கவும்.
Connection encrypt செய்யப்படாததால் shop-இன் சொந்த Wi-Fi-ல் மட்டும் பயன்படுத்தவும்.

## வேறு கடைகளுக்கு விற்கும்போது

**Setup file உருவாக்க:** `powershell -ExecutionPolicy Bypass -File installer\build.ps1`. `dist` folder-ல் Setup.exe வரும்.
இந்தக் கடையின் `data` அதில் சேராது. Setup.exe-ஐ மட்டும் கொடுக்கவும்; `pos` folder-ஐ கொடுக்க வேண்டாம்.

**முதலில் ஒரு தடவை:** `seller.json`-ல் உங்கள் WhatsApp number-ஐ போடவும் (உதாரணம்: `{ "whatsapp": "94771234567" }`). இல்லாவிட்டால் build ஆகாது.

**License key கொடுக்க:** கடைக்காரர் POS-ல் Help அழுத்தி Computer ID-ஐ அனுப்புவார். பிறகு `pos` folder-ல்:

```
node seller/make-license.js "கடைப் பெயர்" 1A2B-3C4D-5E6F 2027-12-31
```

வரும் key-ஐ அனுப்பவும்; கடைக்காரர் Settings > License-ல் paste செய்து Activate அழுத்துவார். Renew-க்கும் இதே, புதிய தேதியுடன்.
கொடுத்த keys எல்லாம் `seller\licenses.csv`-ல் சேரும். ஒரு key ஒரு computer-க்கு மட்டும்; computer மாறினால் புதிய key தேவை.

- Key இல்லாமல்: 14 நாள் trial. பிறகு புதிய bill, quotation போட முடியாது; பழைய bills, payments, backup வேலை செய்யும்.
- Support தேதி முடிந்தால்: நினைவூட்டல் மட்டும் வரும், எதுவும் நிற்காது.

**`seller` folder-ஐ யாருக்கும் கொடுக்க வேண்டாம்.** `license-private.pem` தொலைந்தால் புதிய keys உருவாக்க முடியாது; pen drive-ல் ஒரு copy வைக்கவும்.

**Update:** `package.json`-ல் `version`-ஐ உயர்த்தி, `npm test` ஓட்டி, மீண்டும் build செய்யவும். கடையில் புதிய Setup.exe-ஐ ஓட்டினால் போதும்.
Data மாறாது; update-க்கு முன் ஒரு copy `data\before-update`-ல் சேமிக்கப்படும். புதிய version தொடங்காவிட்டால் பழையது தானாகத் திரும்பும்.

**Install ஆகும் இடம்:** `%LOCALAPPDATA%\PrintShopPOS` (`app` = program, `data` = கடையின் data).

**Admin password மறந்தால்:** login page > "Forgot the admin password?" > recovery code.
Code-உம் தொலைந்தால், கடையின் computer-ல் PowerShell-ல் (`reset-password.js` pen drive-ல் இருக்கட்டும்):

```
& "$env:LOCALAPPDATA\PrintShopPOS\app\node.exe" E:\reset-password.js "$env:LOCALAPPDATA\PrintShopPOS\data"
& "$env:LOCALAPPDATA\PrintShopPOS\app\node.exe" E:\reset-password.js "$env:LOCALAPPDATA\PrintShopPOS\data" <username> <new password>
```

முதல் வரி admin usernames-ஐ காட்டும்; இரண்டாவது password-ஐ மாற்றும். கேட்பவர் கடை உரிமையாளர்தானா என்று உறுதி செய்த பின்பே செய்யவும்.

## Developer

`npm test` runs the tests. `server.js` is the API, `db.js` the SQLite schema and sample data, `public/` the screens.
`public/pricing.js` is shared by both sides. No npm packages are used.

## Online POS (ஒரு server, பல கடைகள்)

- `start-hosted.bat`: இந்த computer-ல் சோதிக்க. Seller பக்கம்: http://admin.localhost:4100
- ஒவ்வொரு கடைக்கும் தனி address (`கடை.domain`) மற்றும் தனி database (`hosted-data\shops\கடை`). ஒன்றின் data இன்னொன்றுக்குத் தெரியாது.
- Seller பக்கத்தில் கடை சேர்க்க, நிறுத்த, admin password மாற்ற, paid until தேதி போடலாம். கடைகளின் விற்பனை விவரம் காட்டப்படாது.
- Seller password மறந்தால்: `node hosted.js --new-password`
- Internet-ல் போடும்போது: `DOMAIN=உங்கள்domain SECURE=1`, முன்னால் HTTPS proxy (எ.கா. Caddy), மற்றும் `hosted-data`-வுக்கு வேறு இடத்தில் backup அவசியம்.

### Email code (வங்கி app போல் பாதுகாப்பு)

Online system-ல் மட்டும். Password சரியாக இருந்தாலும், உரிமையாளரின் email-க்கு வரும் 6 இலக்க code-உம் தேவை.

- **Server-ல் SMTP அமைக்க** (Gmail "App password" அல்லது Brevo/Mailgun போன்றது): `SMTP_HOST=smtp.gmail.com`, `SMTP_PORT=465`, `SMTP_USER=உங்கள்@gmail.com`, `SMTP_PASS=app-password`, `SMTP_FROM="Print POS <உங்கள்@gmail.com>"` (port 587 என்றால் `SMTP_SECURE=starttls`). இவை server-ன் environment-ல் மட்டும்; code-ல் அல்லது GitHub-ல் போடக்கூடாது.
- Seller பக்கத்தில் கடை சேர்க்கும்போது **Owner email** கொடுங்கள். அந்த admin-க்கு code கட்டாயம்.
- Code 10 நிமிடம் செல்லும்; 5 தவறான முயற்சிக்குப் பின் செயலிழக்கும்.
- **Trust this computer for 30 days**: கடை counter computer-ல் ஒருமுறை code கொடுத்தால் 30 நாள் கேட்காது. Password மாற்றினால் / email மாற்றினால் / Reset செய்தால் இது அழியும்.
- **Cashier**: Settings > Users-ல் cashier-க்கு அவர்களின் சொந்த email கொடுத்து "Ask for a code…" tick செய்தால், code அவர்கள் email-க்குப் போகும். Email இல்லாத cashier password மட்டும். Admin தன் email-ஐ தானே மாற்ற முடியாது (seller மட்டும்).
- **Forgot password**: login பக்கத்தில் link; email-க்கு code வந்து புதிய password வைக்கலாம். Email இல்லாத user-க்கு admin / seller புதிய password கொடுக்க வேண்டும்.
- **அவசரம்** (உரிமையாளர் email-ஐத் திறக்க முடியவில்லை): Seller பக்கத்தில் Edit > "Pause email codes". பிறகு மீண்டும் on செய்யவும்.
- SMTP அமைக்காவிட்டால் code அம்சம் தானாக OFF (password மட்டும்); seller பக்கத்தில் எச்சரிக்கை தெரியும்.
- Setup-file install செய்யும் கடைகளுக்கு இது பொருந்தாது.
  இவை இன்னும் அமைக்கப்படவில்லை.

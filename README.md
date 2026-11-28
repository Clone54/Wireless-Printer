# Epson L3210 Wireless & Cloud Print Server (ESP32-S3)

Print from **anywhere** using the **web portal** (PDFs, images, and Office docs), **Telegram Bot**, or your **Windows/Mac laptop** (standard Epson L3210 driver), with **no local PC required at the printer**.

Live Portal: `https://wireless-printer.onrender.com`

---

## Current Features

* **Web Portal + Google Sign-In (`Firebase Auth` & `Firestore`)**
  * Upload **PDF**, **PNG/JPG**, and **Office files** (`.doc`, `.docx`, `.ppt`, `.pptx`, `.xls`, `.xlsx`, `.odt`, `.txt`, `.rtf` converted via LibreOffice).
  * Supports **ID Card / NID**, **Passport Photo** (top-left row-by-row grid, min 5 copies), and **Photo Glossy** presets, plus paper size, orientation, copies, color/B&W, and page range.
  * **Smart Per-Page Billing (BDT):** Automatically detects color vs. B&W pages in mixed PDFs, tracks per-user dues, and caches Firestore in RAM (`dbCache`) to stay within Spark free-tier limits.
  * **Admin Dashboard (`Home`, `Users`, `Jobs`):** Per-user `Authorized` / `Unauthorized` access control, queue **Pause / Resume**, and live print progress (`printing (XX%)` + remaining pages).
* **Telegram Admin Bot**
  * Instant approval cards for unauthorized users or special presets with **Approve & Print** / **Cancel** buttons.
  * **Direct Print from Chat:** Send any PDF, `.docx`, or photo directly to the bot with optional captions (`bw`, `2 copies`, `landscape`, `A5`).
  * **Bot Commands:** `/status`, `/pause`, `/resume`, `/dues`, `/reset <email>`, `/authorize <email>`, `/revoke <email>`, `/rates <color> <bw>`, `/help`.
  * **Automatic Alerts:** Instant Telegram notifications if the ESP32-S3 goes offline for 2+ minutes, comes back online, or if a job fails.
* **ESP32-S3 USB Host + 16×2 Parallel LCD**
  * High-speed USB Host printing to the **Epson EcoTank L3210** (7 MB PSRAM pre-buffer, 32 KB USB bulk chunks, 90s USB timeout, Core 0 non-blocking heartbeat).
  * **1602A Parallel LCD (4-bit mode):** Displays Wi-Fi/IP status, printer connection, and live print progress without needing an I2C backpack.
  * Multi-Wi-Fi auto-connect (4 pre-configured networks in `config.h`) + AP fallback, alongside local Raw TCP (`Port 9100`) printing.

---

## 1. Deploy the Cloud Server (Render.com + Docker)

1. Push the `cloud-server/` folder (`Dockerfile`, `server.js`, `package.json`, `public/index.html`, etc.) to your GitHub repository.
2. On [Render](https://render.com), create a **Web Service** -> **Docker** pointing to `cloud-server/`.
   * `Dockerfile` installs Node.js, **CUPS**, **`printer-driver-escpr`**, **LibreOffice**, and **ImageMagick** (with PDF policy enabled).
3. Configure these **Environment Variables** in Render:
   * `PRINT_TOKEN` — Shared secret between Render and ESP32-S3 (e.g., `ShOyKoT3`)
   * `TELEGRAM_BOT_TOKEN` — Your Telegram BotFather token
   * `TELEGRAM_CHAT_ID` — Your Admin Telegram chat ID
   * `RENDER_EXTERNAL_URL` — `https://wireless-printer.onrender.com`

---

## 2. ESP32-S3 Firmware & Hardware Setup

### Arduino IDE Settings (ESP32 Core `4.0.0`)
* **Board:** `ESP32S3 Dev Module` (`esp32:esp32:esp32s3:USBMode=default,FlashSize=16M,PartitionScheme=app3M_fat9M_16MB,PSRAM=opi`)
* **Flash / PSRAM:** 16 MB Flash, 8 MB OPI PSRAM
* **Config:** Edit `config.h` with your Wi-Fi credentials, `CLOUD_SERVER_URL`, and `CLOUD_PRINT_TOKEN`, then flash `ESP32S3_PrintServer.ino`.

### 1602A Parallel LCD Pinout (ESP32-S3)
| LCD Pin | Function | Connection |
| :--- | :--- | :--- |
| `1 (VSS)`, `5 (RW)`, `16 (K)` | Ground / Write / Backlight - | `GND` |
| `2 (VDD)`, `15 (A)` | Power / Backlight + | External `5V` (shared with ESP32 `5Vin`) |
| `3 (V0)` | Contrast | `GND` (or `220Ω–470Ω` to `GND`) |
| `4 (RS)` | Register Select | `GPIO 4` |
| `6 (E)` | Enable | `GPIO 5` |
| `11 (D4)` – `14 (D7)` | 4-Bit Data | `GPIO 6`, `GPIO 7`, `GPIO 15`, `GPIO 16` |

*(Optional: Connect an IR Obstacle Sensor to `GPIO 17` at 3.3V-safe level behind the rear paper tray for low-paper alerts.)*

---

## 3. Print from Phone / Browser (Anywhere)

1. Open `https://wireless-printer.onrender.com` and sign in with Google.
2. Select a PDF, image, or Office document (or choose a preset like **ID Card** / **Passport Photo**).
3. Tap **Print** (authorized users print immediately; unauthorized users or special presets go to the Admin/Telegram approval queue).

---

## 4. Print & Manage from Telegram

* Send any **PDF**, **`.docx`**, or **photo** directly to your bot (add captions like `bw 2 copies landscape` if needed).
* Use `/dues`, `/reset <email>`, `/authorize <email>`, `/revoke <email>`, `/rates <color> <bw>`, `/pause`, `/resume`, or `/status` directly from chat.

---

## 5. Print from Windows / Mac Laptop

* **Same Local Network:** Add a Standard TCP/IP Printer in Windows **Printers & scanners** pointing to the ESP32-S3 IP shown on the LCD (**Protocol:** Raw, **Port:** `9100`, **Driver:** `EPSON L3210 Series`, with **Enable bidirectional support** unchecked).
* **Remote Network (Relay):** Point the printer port to `127.0.0.1:9100`, configure `laptop-relay/start_relay.bat` with your Render URL and `PRINT_TOKEN`, and run it before printing.

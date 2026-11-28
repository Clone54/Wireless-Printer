FROM debian:bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    nodejs \
    npm \
    cups \
    cups-bsd \
    cups-client \
    cups-filters \
    printer-driver-escpr \
    ghostscript \
    poppler-utils \
    imagemagick \
    libreoffice-writer \
    libreoffice-impress \
    libreoffice-calc \
    fonts-liberation \
    fonts-liberation2 \
    fonts-crosextra-carlito \
    fonts-crosextra-caladea \
    fonts-open-sans \
    fonts-dejavu-core \
    fonts-noto-color-emoji \
    fonts-lohit-beng-bengali \
    fonts-beng-extra \
    zip \
    unzip \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

# Optional custom/Bijoy fonts (drop SutonnyMJ.ttf into cloud-server/fonts/)
COPY fonts/ /usr/local/share/fonts/custom/

# Map Windows/Office & Bangla Unicode fonts cleanly
RUN cat <<'FONTCONF' > /etc/fonts/local.conf
<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
<fontconfig>
  <alias>
    <family>Impact</family>
    <prefer><family>Liberation Sans Narrow</family><family>Carlito</family><family>Liberation Sans</family></prefer>
  </alias>
  <alias>
    <family>Arial Narrow</family>
    <prefer><family>Liberation Sans Narrow</family></prefer>
  </alias>
  <alias>
    <family>Calibri</family>
    <prefer><family>Carlito</family></prefer>
  </alias>
  <alias>
    <family>Calibri Light</family>
    <prefer><family>Carlito</family></prefer>
  </alias>
  <alias>
    <family>Cambria</family>
    <prefer><family>Caladea</family></prefer>
  </alias>
  <alias>
    <family>Times New Roman</family>
    <prefer><family>Liberation Serif</family></prefer>
  </alias>
  <alias>
    <family>Arial</family>
    <prefer><family>Liberation Sans</family></prefer>
  </alias>
  <alias>
    <family>Segoe UI</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Segoe UI Symbol</family>
    <prefer><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Segoe UI Emoji</family>
    <prefer><family>Noto Color Emoji</family><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Vrinda</family>
    <prefer><family>Lohit Bengali</family><family>Mukti</family></prefer>
  </alias>
  <alias>
    <family>Nirmala UI</family>
    <prefer><family>Lohit Bengali</family><family>DejaVu Sans</family></prefer>
  </alias>
  <alias>
    <family>Shonar Bangla</family>
    <prefer><family>Lohit Bengali</family><family>Mukti</family></prefer>
  </alias>
  <alias>
    <family>SolaimanLipi</family>
    <prefer><family>Lohit Bengali</family><family>Mukti</family></prefer>
  </alias>
  <alias>
    <family>Nikosh</family>
    <prefer><family>Lohit Bengali</family><family>Mukti</family></prefer>
  </alias>
  <alias>
    <family>Kalpurush</family>
    <prefer><family>Lohit Bengali</family><family>Mukti</family></prefer>
  </alias>
  <alias>
    <family>Siyam Rupali</family>
    <prefer><family>Lohit Bengali</family><family>Mukti</family></prefer>
  </alias>
  <alias>
    <family>Noto Sans Bengali</family>
    <prefer><family>Lohit Bengali</family><family>Mukti</family></prefer>
  </alias>
</fontconfig>
FONTCONF
RUN fc-cache -f

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev

COPY . .
RUN chmod +x /app/entrypoint.sh

# Allow ImageMagick PDF write and CUPS FileDevice
RUN sed -i 's/rights="none" pattern="PDF"/rights="read|write" pattern="PDF"/g' /etc/ImageMagick-6/policy.xml || true

# Allow CUPS FileDevice so lpadmin can materialize the Epson PPD
RUN echo "FileDevice Yes" >> /etc/cups/cups-files.conf

EXPOSE 3000
ENTRYPOINT ["/app/entrypoint.sh"]

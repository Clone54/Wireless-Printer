const express = require('express');
const multer = require('multer');
const fs = require('fs');
const https = require('https');


function telegramApi(method, bodyObj) {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) return Promise.resolve(null);
  const payload = JSON.stringify(bodyObj || {});
  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.telegram.org',
      path: `/bot${botToken}/${method}`,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload)
      },
      timeout: 8000
    }, (res) => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { resolve(null); }
      });
    });
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(payload);
    req.end();
  });
}

function sendAdminTelegram(job, reasonLabel = 'Approval Required') {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) {
    console.warn('[Telegram] TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID not set; skipping alert.');
    return Promise.resolve(false);
  }
  const appUrl = (process.env.RENDER_EXTERNAL_URL || 'https://wireless-printer.onrender.com').replace(/\/$/, '');
  const text = [
    `🖨️ Print Request (${reasonLabel})`,
    '',
    `👤 Name: ${job.userName || '—'}`,
    `📧 Email: ${job.userEmail}`,
    `📄 File: ${job.name}`,
    `🎨 Mode: ${job.colorMode} (${job.totalPages} sheet)`,
    `💰 Amount: ${job.costBdt} BDT`,
    '',
    `Tap Approve below or open Admin Dashboard: ${appUrl}`
  ].join('\n');

  return telegramApi('sendMessage', {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[
        { text: '✅ Approve & Print', callback_data: `approve:${job.id}` },
        { text: '❌ Cancel', callback_data: `cancel:${job.id}` }
      ]]
    }
  }).then(r => {
    if (r && r.ok) {
      console.log(`[Telegram] Admin notified for job ${job.id}`);
      return true;
    }
    console.error('[Telegram] Failed:', r);
    return false;
  });
}


function downloadTelegramFile(fileId, destPath) {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) return Promise.resolve(false);
  return telegramApi('getFile', { file_id: fileId }).then((info) => {
    if (!info || !info.ok || !info.result || !info.result.file_path) return false;
    const fileUrl = `https://api.telegram.org/file/bot${botToken}/${info.result.file_path}`;
    return new Promise((resolve) => {
      https.get(fileUrl, { timeout: 25000 }, (res) => {
        if (res.statusCode !== 200) { resolve(false); return; }
        const ws = fs.createWriteStream(destPath);
        res.pipe(ws);
        ws.on('finish', () => ws.close(() => resolve(true)));
        ws.on('error', () => resolve(false));
      }).on('error', () => resolve(false));
    });
  });
}

let espWasOnline = false;
let offlineAlertSent = false;
setInterval(() => {
  if (lastEspSeen === 0) return;
  const isOnline = (Date.now() - lastEspSeen) < 15000;
  if (isOnline) {
    espWasOnline = true;
    if (offlineAlertSent) {
      offlineAlertSent = false;
      const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
      const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
      if (botToken && chatId) {
        telegramApi('sendMessage', { chat_id: chatId, text: '🟢 ESP32-S3 Print Server is back ONLINE!' }).catch(() => {});
      }
    }
  } else if (espWasOnline && !offlineAlertSent && (Date.now() - lastEspSeen) > 120000) {
    offlineAlertSent = true;
    const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
    if (botToken && chatId) {
      telegramApi('sendMessage', { chat_id: chatId, text: '⚠️ Alert: ESP32-S3 Print Server has been OFFLINE for 2+ minutes!' }).catch(() => {});
    }
  }
}, 15000);

function sendTelegramFailAlert(job) {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) return;
  telegramApi('sendMessage', {
    chat_id: chatId,
    text: `❌ Print Failed: "${job.name}"\n👤 Name: ${job.userName || '—'}\n📧 Email: ${job.userEmail || '—'}\n💰 Cost: ${job.costBdt || 0} BDT`
  }).catch(() => {});
}

let tgPollOffset = 0;
function startTelegramPoller() {
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) return;

  telegramApi('setMyCommands', {
    commands: [
      { command: 'status', description: 'Printer, Wi-Fi & queue info' },
      { command: 'pause', description: 'Pause print queue' },
      { command: 'resume', description: 'Resume print queue' },
      { command: 'dues', description: 'List unpaid user balances' },
      { command: 'reset', description: 'Clear user due (/reset email)' },
      { command: 'authorize', description: 'Allow direct print (/authorize email)' },
      { command: 'revoke', description: 'Require approval (/revoke email)' },
      { command: 'rates', description: 'Set rates (/rates color bw)' },
      { command: 'keepalive', description: 'Print CMYK nozzle keepalive strip' },
      { command: 'help', description: 'Show all bot commands' }
    ]
  }).catch(() => {});

  setInterval(async () => {
    try {
      const res = await telegramApi('getUpdates', { offset: tgPollOffset, timeout: 0, allowed_updates: ['callback_query', 'message'] });
      if (!res || !res.ok || !Array.isArray(res.result)) return;
      for (const upd of res.result) {
        tgPollOffset = upd.update_id + 1;

        if (upd.message && upd.message.chat && String(upd.message.chat.id) === chatId) {
          // A. Direct file/photo printing from Telegram
          if (upd.message.document || (Array.isArray(upd.message.photo) && upd.message.photo.length > 0)) {
            const doc = upd.message.document;
            const fileId = doc ? doc.file_id : upd.message.photo[upd.message.photo.length - 1].file_id;
            const origName = doc && doc.file_name ? doc.file_name : `telegram_photo_${Date.now()}.jpg`;
            let ext = path.extname(origName).toLowerCase() || '.jpg';
            const jobId = crypto.randomBytes(6).toString('hex');
            let localPath = path.join(UPLOADS_DIR, `tg_${jobId}${ext}`);
            await telegramApi('sendMessage', { chat_id: chatId, text: `⏳ Processing "${origName}"...` });
            const dlOk = await downloadTelegramFile(fileId, localPath);
            if (!dlOk || !fs.existsSync(localPath)) {
              await telegramApi('sendMessage', { chat_id: chatId, text: `❌ Failed to download "${origName}" from Telegram.` });
              continue;
            }
            const cap = String(upd.message.caption || '').toLowerCase();
            const isGray = /\b(bw|b&w|gray|grey|mono)\b/.test(cap);
            const orientation = /\blandscape\b/.test(cap) ? 'landscape' : 'portrait';
            const paper = /\ba5\b/.test(cap) ? 'A5' : (/\bletter\b/.test(cap) ? 'Letter' : 'A4');
            const copyMatch = cap.match(/(\d+)\s*cop/);
            const copies = copyMatch ? Math.max(1, Math.min(20, parseInt(copyMatch[1], 10) || 1)) : 1;

            const extraTmp = [];
            try {
              if (OFFICE_EXTS.has(ext)) {
                const convPdf = await convertOfficeToPdf(localPath, JOBS_DIR);
                if (!convPdf) throw new Error('Office conversion failed');
                extraTmp.push(localPath);
                localPath = convPdf;
                ext = '.pdf';
              }
              const pageList = await getSelectedPageList(localPath, ext, 'all', '');
              const sheetsPerCopy = pageList.length;
              const totalPages = sheetsPerCopy * copies;
              let sheetColorPcts = pageList.map(() => 0);
              if (!isGray) {
                if (ext === '.pdf') {
                  const pctMap = await detectPdfPageColorPcts(localPath, Math.max(...pageList, 1));
                  sheetColorPcts = pageList.map(p => pctMap[p] || 0);
                } else {
                  const imgPct = await detectImageColorPct(localPath);
                  sheetColorPcts = pageList.map(() => imgPct);
                }
              }
              const sheetIsColor = sheetColorPcts.map(pct => !isGray && pct > COLOR_GRACE_PCT);
              const colorSheets = sheetIsColor.filter(Boolean).length * copies;
              const bwSheets = totalPages - colorSheets;
              const effColorMode = (colorSheets > 0 && bwSheets > 0) ? `Mixed (${colorSheets}C+${bwSheets}B)` : (colorSheets > 0 ? 'Color' : 'B&W');
              const effInk = colorSheets === 0 ? 'MONO' : 'COLOR';
              const rawCost = sheetColorPcts.reduce((sum, pct) => sum + getTierCostByColorPct(pct, isGray), 0) * copies;
              const costBdt = Math.round(rawCost);
              const envVars = { PPD: PPD_PATH, PRINTER: 'epson_l3210', CUPS_SERVERROOT: '/etc/cups' };
              const cupsOpts = ['-o', `PageSize=${paper}`, '-o', `media=${paper}`, '-o', `Ink=${effInk}`, '-o', 'MediaType=PLAIN_NORMAL', '-o', 'fit-to-page', '-o', 'outputorder=reverse'];
              if (orientation === 'landscape') cupsOpts.push('-o', 'landscape');
              const optsStr = `PageSize=${paper} media=${paper} Ink=${effInk} MediaType=PLAIN_NORMAL fit-to-page`;
              const rBuf = await renderEscprBuffer({ inputPath: localPath, ext, originalName: origName, paper, cupsOpts, copies, optsStr, envVars });
              if (!isValidEscpr(rBuf.finalBuf)) throw new Error('ESC/P-R conversion failed');
              const outPath = path.join(JOBS_DIR, `${jobId}.prn`);
              fs.writeFileSync(outPath, rBuf.finalBuf);
              const job = {
                id: jobId, uid: 'admin_telegram', userEmail: ADMIN_EMAIL, userName: 'Admin (Telegram)',
                name: origName, source: 'Telegram', device: 'Telegram Bot', ip: 'telegram',
                colorMode: effColorMode, colorSheets, bwSheets, pagesPerCopy: sheetsPerCopy, pagesPerSheet: 1,
                copies, totalPages, costBdt, paper, orientation, quality: 'PLAIN_NORMAL',
                pageMode: 'all', customPages: '', size: rBuf.finalBuf.length,
                chunks: [{ index: 0, filePath: outPath, size: rBuf.finalBuf.length }], currentChunk: 0,
                status: 'queued', createdAt: new Date().toISOString(), filePath: outPath
              };
              jobs.push(job);
              await saveJobToFirestore(job);
              await telegramApi('sendMessage', { chat_id: chatId, text: `✅ Queued "${origName}"\n📄 ${totalPages} sheet(s) • ${effColorMode} • ${costBdt} BDT` });
            } catch (err) {
              await telegramApi('sendMessage', { chat_id: chatId, text: `❌ Could not print "${origName}": ${err.message}` });
            } finally {
              if (fs.existsSync(localPath)) fs.unlink(localPath, () => {});
              for (const tf of extraTmp) { if (fs.existsSync(tf)) fs.unlink(tf, () => {}); }
            }
            continue;
          }

          if (!upd.message.text) continue;
          const parts = String(upd.message.text).trim().split(/\s+/);
          const cmd = parts[0].toLowerCase().split('@')[0];

          if (cmd === '/keepalive') {
            await telegramApi('sendMessage', { chat_id: chatId, text: '⏳ Generating CMYK nozzle keepalive strip...' });
            const kaJob = await queueKeepaliveJob();
            await telegramApi('sendMessage', {
              chat_id: chatId,
              text: kaJob ? '✅ Nozzle keepalive strip queued (0 BDT).' : '❌ Failed to generate keepalive strip.'
            });
          } else if (cmd === '/status' || cmd === '/start') {
            const espOnline = (Date.now() - lastEspSeen) < 15000;
            const printingJob = jobs.find(j => j.status === 'printing');
            const queuedJobs = jobs.filter(j => j.status === 'queued');
            const awaitingJobs = jobs.filter(j => j.status === 'awaiting_admin');
            const queuedPages = queuedJobs.reduce((acc, j) => acc + Number(j.totalPages || 1), 0);
            const reply = [
              '🖨️ Printer Status',
              '',
              `• ESP32-S3: ${espOnline ? `🟢 Online (${espPrinterStatus})` : '🟡 Offline'}`,
              `• Wi-Fi: ${espOnline && espWifiSsid ? espWifiSsid : '—'}`,
              `• Queue: ${queuePaused ? '⏸️ PAUSED' : '▶️ ACTIVE'}`,
              `• Rates: Color ${rateColorBdt} BDT • B&W ${rateBwBdt} BDT`,
              `• Printing Now: ${printingJob ? `${printingJob.name} (${printingJob.progress || 0}%)` : 'None'}`,
              `• Queued: ${queuedJobs.length} job(s) (${queuedPages} page(s))`,
              `• Awaiting Approval: ${awaitingJobs.length} job(s)`,
              '',
              'Send /help for all commands or send any PDF/Word/Photo to print!'
            ].join('\n');
            await telegramApi('sendMessage', { chat_id: chatId, text: reply });
          } else if (cmd === '/pause') {
            queuePaused = true;
            if (db) {
              db.collection('settings').doc('queue').set({
                paused: true, updatedBy: 'telegram', updatedAt: new Date().toISOString()
              }, { merge: true }).catch(() => {});
            }
            await telegramApi('sendMessage', { chat_id: chatId, text: '⏸️ Print queue PAUSED. Send /resume when ready.' });
          } else if (cmd === '/resume') {
            queuePaused = false;
            if (db) {
              db.collection('settings').doc('queue').set({
                paused: false, updatedBy: 'telegram', updatedAt: new Date().toISOString()
              }, { merge: true }).catch(() => {});
            }
            await telegramApi('sendMessage', { chat_id: chatId, text: '▶️ Print queue RESUMED! Queued jobs will start printing now.' });
          } else if (cmd === '/dues') {
            await ensureDbCacheLoaded();
            const list = Object.values(dbCache.users)
              .map(u => ({ email: u.email || u.uid, due: resolveUserDueBdt(u) }))
              .filter(x => x.due > 0)
              .sort((a, b) => b.due - a.due);
            const total = list.reduce((a, x) => a + x.due, 0);
            const lines = list.length
              ? list.map(x => `• ${x.email}: ${x.due} BDT`)
              : ['All users are paid up (0 BDT due).'];
            await telegramApi('sendMessage', { chat_id: chatId, text: `💰 Unpaid Dues (Total: ${total} BDT)\n\n${lines.join('\n')}` });
          } else if (cmd === '/reset') {
            await ensureDbCacheLoaded();
            const targetEmail = (parts[1] || '').toLowerCase();
            const u = Object.values(dbCache.users).find(x => (x.email || '').toLowerCase() === targetEmail);
            if (!u) {
              await telegramApi('sendMessage', { chat_id: chatId, text: 'Usage: /reset user@gmail.com (user not found)' });
            } else {
              memoryUserDues[u.uid] = { dueColorPages: 0, dueBwPages: 0 };
              u.dueColorPages = 0; u.dueBwPages = 0; u.dueAmountBdt = 0; u.dueResetFlag = true;
              if (db) {
                db.collection('users').doc(u.uid).set({
                  dueColorPages: 0, dueBwPages: 0, dueAmountBdt: 0, dueResetFlag: true,
                  lastPaidAt: new Date().toISOString(), lastPaidBy: 'telegram'
                }, { merge: true }).catch(() => {});
              }
              await telegramApi('sendMessage', { chat_id: chatId, text: `✅ Reset ${u.email}'s due to 0 BDT.` });
            }
          } else if (cmd === '/authorize' || cmd === '/revoke') {
            await ensureDbCacheLoaded();
            const authVal = (cmd === '/authorize');
            const targetEmail = (parts[1] || '').toLowerCase();
            const u = Object.values(dbCache.users).find(x => (x.email || '').toLowerCase() === targetEmail);
            if (!u) {
              await telegramApi('sendMessage', { chat_id: chatId, text: `Usage: ${cmd} user@gmail.com (user not found)` });
            } else {
              u.authorized = authVal;
              if (db) {
                db.collection('users').doc(u.uid).set({
                  authorized: authVal, authorizedBy: 'telegram', authorizedAt: new Date().toISOString()
                }, { merge: true }).catch(() => {});
              }
              await telegramApi('sendMessage', { chat_id: chatId, text: `${authVal ? '✅ Authorized' : '🔒 Revoked'} ${u.email}` });
            }
          } else if (cmd === '/rates') {
            if (parts.length >= 6) {
              const t1 = parseFloat(parts[1]), t2 = parseFloat(parts[2]), t3 = parseFloat(parts[3]), t4 = parseFloat(parts[4]), b = parseFloat(parts[5]);
              if ([t1, t2, t3, t4, b].some(v => !Number.isFinite(v) || v < 0 || v > 500)) {
                await telegramApi('sendMessage', { chat_id: chatId, text: 'Invalid values. Usage: /rates <0-5%> <6-10%> <10-15%> <>15%> <bw>\nExample: /rates 2.5 3 4 5 3' });
              } else {
                rateColorT1Bdt = Math.round(t1 * 100) / 100;
                rateColorT2Bdt = Math.round(t2 * 100) / 100;
                rateColorT3Bdt = Math.round(t3 * 100) / 100;
                rateColorT4Bdt = Math.round(t4 * 100) / 100;
                rateColorBdt = rateColorT3Bdt;
                rateBwBdt = Math.round(b * 100) / 100;
                dbCache.rates = getCurrentRatesObj();
                if (db) {
                  db.collection('settings').doc('pricing').set({
                    ...getCurrentRatesObj(), updatedBy: 'telegram', updatedAt: new Date().toISOString()
                  }, { merge: true }).catch(() => {});
                }
                await telegramApi('sendMessage', { chat_id: chatId, text: `✅ Updated rates:\n• 0-5%: ${rateColorT1Bdt} BDT\n• 6-10%: ${rateColorT2Bdt} BDT\n• 10-15%: ${rateColorT3Bdt} BDT\n• >15%: ${rateColorT4Bdt} BDT\n• B&W: ${rateBwBdt} BDT` });
              }
            } else {
              await telegramApi('sendMessage', {
                chat_id: chatId,
                text: `Usage: /rates <0-5%> <6-10%> <10-15%> <>15%> <bw>\nExample: /rates 2.5 3 4 5 3\nCurrent: 0-5%=${rateColorT1Bdt}, 6-10%=${rateColorT2Bdt}, 10-15%=${rateColorT3Bdt}, >15%=${rateColorT4Bdt}, B&W=${rateBwBdt}`
              });
            }
          } else if (cmd === '/help') {
            await telegramApi('sendMessage', {
              chat_id: chatId,
              text: [
                '🤖 Admin Bot Commands:',
                '/status — Printer, Wi-Fi & queue info',
                '/pause — Pause print queue',
                '/resume — Resume print queue',
                '/dues — List unpaid user balances',
                '/reset <email> — Clear a user\'s due',
                '/authorize <email> — Allow direct print',
                '/revoke <email> — Require approval',
                '/rates <color> <bw> — Update BDT rates',
                '',
                '📄 Send any PDF, Word, or Photo (with optional caption like "bw 2 copies landscape") to print directly!'
              ].join('\n')
            });
          }
          continue;
        }

        const cb = upd.callback_query;
        if (!cb || !cb.data || !cb.message) continue;
        if (String(cb.message.chat.id) !== chatId) continue;
        if (String(cb.data) === 'keepalive:print') {
          const kaJob = await queueKeepaliveJob();
          await telegramApi('answerCallbackQuery', { callback_query_id: cb.id, text: kaJob ? 'Keepalive queued!' : 'Failed' });
          await telegramApi('sendMessage', { chat_id: chatId, text: kaJob ? '✅ Nozzle keepalive strip queued (0 BDT).' : '❌ Keepalive failed.' });
          continue;
        }
        if (String(cb.data) === 'keepalive:skip') {
          lastColorPrintedAt = Date.now();
          keepaliveAlertSent = false;
          await telegramApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Snoozed for 5 days' });
          continue;
        }

        const [action, jobId] = String(cb.data).split(':');
        const idx = jobs.findIndex(j => j.id === jobId);
        if (action === 'approve') {
          if (idx === -1) {
            await telegramApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Job no longer in active memory.', show_alert: true });
            continue;
          }
          const [job] = jobs.splice(idx, 1);
          job.status = 'queued';
          job.progress = 0;
          jobs.push(job);
          cacheUpsertJob({ id: job.id, status: 'queued' });
          if (db) db.collection('print_jobs').doc(job.id).update({ status: 'queued' }).catch(() => {});
          await telegramApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Approved! Printing started.' });
          await telegramApi('editMessageText', {
            chat_id: chatId,
            message_id: cb.message.message_id,
            text: `${cb.message.text}\n\n✅ APPROVED — Queued for printing`
          });
          console.log(`[Telegram] Approved job ${jobId}`);
        } else if (action === 'cancel') {
          if (idx !== -1) {
            jobs[idx].status = 'cancelled';
            cleanupJobFiles(jobs[idx]);
          }
          const cj = dbCache.jobs.find(j => j.id === jobId);
          if (cj) cj.status = 'cancelled';
          if (db) db.collection('print_jobs').doc(jobId).update({ status: 'cancelled' }).catch(() => {});
          await telegramApi('answerCallbackQuery', { callback_query_id: cb.id, text: 'Job cancelled.' });
          await telegramApi('editMessageText', {
            chat_id: chatId,
            message_id: cb.message.message_id,
            text: `${cb.message.text}\n\n❌ CANCELLED by Admin`
          });
          console.log(`[Telegram] Cancelled job ${jobId}`);
        }
      }
    } catch (e) {}
  }, 4000);
}

function sendAdminBrevoEmail(job) {
  const apiKey = (process.env.BREVO_API_KEY || '').trim();
  if (!apiKey) {
    console.warn('[Brevo] BREVO_API_KEY not set; skipping admin email notification.');
    return Promise.resolve(false);
  }
  const senderEmail = (process.env.BREVO_SENDER_EMAIL || ADMIN_EMAIL).trim();
  const appUrl = (process.env.RENDER_EXTERNAL_URL || 'https://wireless-printer.onrender.com').replace(/\/$/, '');
  const payload = JSON.stringify({
    sender: { name: 'Firoz Cloud Print', email: senderEmail },
    to: [{ email: ADMIN_EMAIL, name: 'Admin' }],
    subject: `[Photo Glossy Request] ${job.name} (${job.costBdt} BDT)`,
    htmlContent: `
      <div style="font-family:system-ui,sans-serif;max-width:520px;padding:16px;border:1px solid #e2e8f0;border-radius:10px;">
        <h2 style="margin:0 0 10px;color:#0f172a;">New Photo Glossy Print Request</h2>
        <p style="margin:6px 0;"><b>User:</b> ${job.userEmail}</p>
        <p style="margin:6px 0;"><b>Document:</b> ${job.name}</p>
        <p style="margin:6px 0;"><b>Mode:</b> ${job.colorMode} (${job.totalPages} sheet)</p>
        <p style="margin:6px 0;"><b>Amount:</b> ${job.costBdt} BDT</p>
        <p style="margin:14px 0 0;">Load Photo Glossy paper into the Epson L3210, then click <b>Start Print</b> on your Admin dashboard:</p>
        <p style="margin:12px 0 0;"><a href="${appUrl}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#fff;text-decoration:none;border-radius:8px;font-weight:600;">Open Admin Dashboard</a></p>
      </div>
    `
  });

  return new Promise((resolve) => {
    const req = https.request({
      hostname: 'api.brevo.com',
      path: '/v3/smtp/email',
      method: 'POST',
      headers: {
        'accept': 'application/json',
        'content-type': 'application/json',
        'api-key': apiKey,
        'content-length': Buffer.byteLength(payload)
      },
      timeout: 8000
    }, (res) => {
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log(`[Brevo] Admin notified for job ${job.id}`);
          resolve(true);
        } else {
          console.error(`[Brevo] Failed (${res.statusCode}):`, body);
          resolve(false);
        }
      });
    });
    req.on('error', (err) => {
      console.error('[Brevo] Request error:', err.message);
      resolve(false);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.write(payload);
    req.end();
  });
}

const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const app = express();
app.set('trust proxy', true);

const PORT = process.env.PORT || 3000;
const PRINT_TOKEN = process.env.PRINT_TOKEN || 'changeme123';
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || 'firozahmedshoykot44@gmail.com').toLowerCase();
let rateColorBdt = 4;
let rateBwBdt = 3;
let rateBwDoubleBdt = 2.5;         // B&W double-sided (2+ double-sided sheets)
let rateBwDoubleOneSheetBdt = 3;   // B&W double-sided (only 1 double-sided sheet)
let rateColorT1Bdt = 2.5; // 0-5% color
let rateColorT2Bdt = 3;   // 6-10% color
let rateColorT3Bdt = 4;   // 10-15% color
let rateColorT4Bdt = 5;   // >15% color

function getCurrentRatesObj() {
  return {
    colorBdt: rateColorBdt,
    bwBdt: rateBwBdt,
    bwDoubleBdt: rateBwDoubleBdt,
    bwDoubleOneSheetBdt: rateBwDoubleOneSheetBdt,
    t1Bdt: rateColorT1Bdt,
    t2Bdt: rateColorT2Bdt,
    t3Bdt: rateColorT3Bdt,
    t4Bdt: rateColorT4Bdt
  };
}
let queuePaused = false;
const PPD_PATH = '/etc/cups/ppd/epson_l3210.ppd';
const JOBS_DIR = '/tmp/jobs';
const UPLOADS_DIR = '/tmp/uploads';

fs.mkdirSync(JOBS_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// --- Firebase Admin (Firestore + Auth Verification) ---
let db = null;
let admin = null;
let webConfig = null;

if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
  try {
    admin = require('firebase-admin');
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
    db = admin.firestore();
    console.log('[Firebase] Admin SDK & Firestore connected');
  } catch (err) {
    console.error('[Firebase] Admin init failed:', err.message);
    db = null;
  }
} else {
  console.log('[Firebase] FIREBASE_SERVICE_ACCOUNT_JSON not set');
}

if (process.env.FIREBASE_WEB_CONFIG_JSON) {
  try {
    webConfig = JSON.parse(process.env.FIREBASE_WEB_CONFIG_JSON);
  } catch (err) {
    console.error('[Firebase] Invalid FIREBASE_WEB_CONFIG_JSON:', err.message);
  }
}

const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: 25 * 1024 * 1024 }
});

const jobs = [];
const memoryUserDues = {};
const dbCache = {
  loaded: false,
  lastAttemptMs: 0,
  rates: { colorBdt: 4, bwBdt: 3, bwDoubleBdt: 2.5, bwDoubleOneSheetBdt: 3, t1Bdt: 2.5, t2Bdt: 3, t3Bdt: 4, t4Bdt: 5 },
  summary: { totalJobs: 0, totalPages: 0, colorPages: 0, bwPages: 0 },
  users: {},
  jobs: []
};

function cacheUpsertJob(jobObj) {
  const idx = dbCache.jobs.findIndex(j => j.id === jobObj.id);
  if (idx >= 0) {
    dbCache.jobs[idx] = { ...dbCache.jobs[idx], ...jobObj };
  } else {
    dbCache.jobs.unshift(jobObj);
    if (dbCache.jobs.length > 100) dbCache.jobs.length = 100;
  }
}

async function ensureDbCacheLoaded() {
  if (!db || dbCache.loaded) return;
  if (Date.now() - dbCache.lastAttemptMs < 300000) return;
  dbCache.lastAttemptMs = Date.now();
  try {
    const [sumDoc, jobsSnap, usersSnap, rateDoc, queueDoc] = await Promise.all([
      db.collection('stats').doc('summary').get(),
      db.collection('print_jobs').orderBy('timestamp', 'desc').limit(100).get(),
      db.collection('users').get(),
      db.collection('settings').doc('pricing').get(),
      db.collection('settings').doc('queue').get()
    ]);
    if (queueDoc.exists) {
      queuePaused = Boolean(queueDoc.data().paused);
    }
    if (rateDoc.exists) {
      const rd = rateDoc.data();
      if (typeof rd.colorBdt === 'number' && rd.colorBdt >= 0) rateColorBdt = rd.colorBdt;
      if (typeof rd.bwBdt === 'number' && rd.bwBdt >= 0) rateBwBdt = rd.bwBdt;
      if (typeof rd.bwDoubleBdt === 'number' && rd.bwDoubleBdt >= 0) rateBwDoubleBdt = rd.bwDoubleBdt;
      if (typeof rd.bwDoubleOneSheetBdt === 'number' && rd.bwDoubleOneSheetBdt >= 0) rateBwDoubleOneSheetBdt = rd.bwDoubleOneSheetBdt;
      if (typeof rd.t1Bdt === 'number' && rd.t1Bdt >= 0) rateColorT1Bdt = rd.t1Bdt;
      if (typeof rd.t2Bdt === 'number' && rd.t2Bdt >= 0) rateColorT2Bdt = rd.t2Bdt;
      if (typeof rd.t3Bdt === 'number' && rd.t3Bdt >= 0) rateColorT3Bdt = rd.t3Bdt;
      if (typeof rd.t4Bdt === 'number' && rd.t4Bdt >= 0) rateColorT4Bdt = rd.t4Bdt;
      dbCache.rates = getCurrentRatesObj();
    }

    if (sumDoc.exists) {
      const d = sumDoc.data();
      dbCache.summary = {
        totalJobs: d.totalJobs || 0,
        totalPages: d.totalPages || 0,
        colorPages: d.colorPages || 0,
        bwPages: d.bwPages || 0
      };
    }

    const loadedUsers = {};
    usersSnap.docs.forEach(doc => {
      const u = doc.data();
      const uid = u.uid || doc.id;
      loadedUsers[uid] = { ...u, uid };
    });
    dbCache.users = { ...loadedUsers, ...dbCache.users };

    const activeIds = new Set(jobs.map(j => j.id));
    const tenMinAgo = Date.now() - 10 * 60 * 1000;
    const loadedJobs = jobsSnap.docs.map(doc => {
      const d = doc.data();
      const jid = d.jobId || doc.id;
      let st = d.status;
      if ((st === 'queued' || st === 'printing') && !activeIds.has(jid)) {
        const ts = d.createdAt ? Date.parse(d.createdAt) : 0;
        if (ts && ts < tenMinAgo) {
          st = 'expired';
          doc.ref.update({ status: 'expired' }).catch(() => {});
        }
      }
      return {
        id: jid,
        uid: d.uid || '',
        userEmail: d.userEmail || '',
        userName: d.userName || '',
        name: d.name,
        source: d.source || 'web',
        device: d.device || d.source,
        colorMode: d.colorMode || 'Color',
        totalPages: d.totalPages || 1,
        costBdt: typeof d.costBdt === 'number'
          ? d.costBdt
          : computeDueBdt(d.colorMode === 'Color' ? (d.totalPages || 1) : 0, d.colorMode === 'B&W' ? (d.totalPages || 1) : 0),
        status: st,
        createdAt: d.createdAt || new Date().toISOString()
      };
    });

    const existingMap = new Map(loadedJobs.map(j => [j.id, j]));
    for (const j of dbCache.jobs) {
      if (!existingMap.has(j.id)) loadedJobs.unshift(j);
    }
    dbCache.jobs = loadedJobs.slice(0, 100);
    dbCache.loaded = true;
    console.log('[Cache] Loaded from Firestore:', dbCache.jobs.length, 'jobs,', Object.keys(dbCache.users).length, 'users');
  } catch (err) {
    console.error('[Cache] Firestore load failed (using RAM fallback):', err.message);
  }
}
let lastEspSeen = 0;
let espPrinterStatus = 'Unknown';
let espWifiSsid = '';

function computeDueBdt(colorPages, bwPages) {
  return Math.round((Number(colorPages || 0) * rateColorBdt) + (Number(bwPages || 0) * rateBwBdt));
}

function decodeFilename(name) {
  if (!name) return 'Document';
  try {
    return Buffer.from(name, 'latin1').toString('utf8');
  } catch {
    return name;
  }
}

function requireDeviceToken(req, res, next) {
  const token = req.headers['x-print-token'] || req.query.token;
  if (!token || token !== PRINT_TOKEN) {
    return res.status(401).json({ error: 'Invalid PRINT_TOKEN' });
  }
  next();
}

async function requireGoogleUser(req, res, next) {
  if (!admin) {
    return res.status(500).json({ error: 'Firebase Admin not configured on server' });
  }
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return res.status(401).json({ error: 'Missing Google sign-in token' });
  }
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    const email = (decoded.email || '').toLowerCase();
    req.user = {
      uid: decoded.uid,
      email,
      name: decoded.name || email || 'User',
      picture: decoded.picture || '',
      isAdmin: email === ADMIN_EMAIL
    };
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired Google session' });
  }
}

function parseDeviceInfo(req) {
  const ua = String(req.headers['user-agent'] || '');
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();

  if (req.headers['x-device-name']) {
    return { device: String(req.headers['x-device-name']).slice(0, 60), ua, ip };
  }

  let os = 'Unknown OS';
  if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Browser';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) browser = 'Safari';
  else if (/Python-urllib/i.test(ua)) browser = 'Laptop Relay';

  return { device: `${os} • ${browser}`, ua: ua.slice(0, 180), ip };
}

function describeHeader(buf) {
  if (!buf || buf.length === 0) return 'EMPTY (0 bytes)';
  const ascii = buf.slice(0, 24).toString('latin1').replace(/[^\x20-\x7E]/g, '.');
  const hex = buf.slice(0, 12).toString('hex');
  return `${buf.length} bytes [ascii="${ascii}" hex=${hex}]`;
}

function isValidEscpr(buf) {
  if (!buf || buf.length < 32) return false;
  const head = buf.slice(0, 8).toString('latin1');
  if (
    head.startsWith('%PDF-') ||
    head.startsWith('%!PS') ||
    head.startsWith('3SaR') ||
    head.startsWith('RaS3') ||
    head.startsWith('2SaR') ||
    head.startsWith('RaS2') ||
    head.startsWith('<!DOC') ||
    head.startsWith('<html')
  ) {
    return false;
  }
  const sample = buf.slice(0, Math.min(buf.length, 8192)).toString('latin1');
  return (
    sample.includes('ESCPR') ||
    sample.includes('@EJL') ||
    sample.includes('REMOTE1') ||
    sample.includes('EPSON') ||
    (buf[0] === 0x1b && buf[1] === 0x40)
  );
}

function runFilter(cmd, args, stdinBuf, envExtra = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      env: { ...process.env, ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', (err) => {
      resolve({ code: -1, stdout: Buffer.alloc(0), stderr: err.message });
    });
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks).toString('utf8').slice(-600)
      });
    });
    if (stdinBuf && stdinBuf.length > 0) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinBuf);
    } else {
      child.stdin.end();
    }
  });
}

async function getSelectedPageList(filePath, ext, pageMode, customPages) {
  if (ext !== '.pdf') return [1];

  const info = await runFilter('pdfinfo', [filePath], null);
  const match = info.stdout.toString('utf8').match(/Pages:\s+(\d+)/i);
  const totalPdfPages = match ? Math.max(1, parseInt(match[1], 10)) : 1;

  if (pageMode === 'odd') {
    const arr = [];
    for (let p = 1; p <= totalPdfPages; p += 2) arr.push(p);
    return arr;
  }
  if (pageMode === 'even') {
    const arr = [];
    for (let p = 2; p <= totalPdfPages; p += 2) arr.push(p);
    return arr;
  }
  if (pageMode === 'custom' && customPages) {
    const selected = new Set();
    for (const part of customPages.split(',')) {
      const range = part.trim().split('-').map(n => parseInt(n, 10));
      if (range.length === 1 && !isNaN(range[0])) {
        if (range[0] >= 1 && range[0] <= totalPdfPages) selected.add(range[0]);
      } else if (range.length === 2 && !isNaN(range[0]) && !isNaN(range[1])) {
        const start = Math.max(1, Math.min(range[0], range[1]));
        const end = Math.min(totalPdfPages, Math.max(range[0], range[1]));
        for (let p = start; p <= end; p++) selected.add(p);
      }
    }
    return selected.size > 0 ? Array.from(selected).sort((a, b) => a - b) : Array.from({ length: totalPdfPages }, (_, i) => i + 1);
  }
  return Array.from({ length: totalPdfPages }, (_, i) => i + 1);
}


const COLOR_GRACE_PCT = 0.35; // Ignore tiny toolbar icons (<0.35% page area) so B&W diagrams stay B&W

function getTierCostByColorPct(colorPct, isGray) {
  if (isGray) return rateBwBdt;
  const pct = Number(colorPct) || 0;
  if (pct <= COLOR_GRACE_PCT) return rateBwBdt; // pure B&W page (or tiny toolbar icon)
  if (pct <= 5) return rateColorT1Bdt;          // 0-5% color -> 2.5 BDT
  if (pct <= 10) return rateColorT2Bdt;         // 6-10% color -> 3 BDT
  if (pct <= 15) return rateColorT3Bdt;         // 10-15% color -> 4 BDT
  return rateColorT4Bdt;                        // >15% color -> 5 BDT
}

async function normalizeToPaperSheet({ inputPath, ext, paper, orientation, outPdfPath }) {
  const dims200 = {
    A4: [1654, 2339],
    A5: [1165, 1654],
    Letter: [1700, 2200]
  };
  let [pgW, pgH] = dims200[paper] || dims200.A4;
  if (orientation === 'landscape') {
    const tmp = pgW; pgW = pgH; pgH = tmp;
  }
  const margin = 48;
  const boxW = pgW - margin * 2;
  const boxH = pgH - margin * 2;

  if (ext !== '.pdf') {
    const r = await runFilter('convert', [
      inputPath, '-auto-orient',
      '-resize', `${boxW}x${boxH}`,
      '-background', 'white',
      '-gravity', 'North',
      '-extent', `${pgW}x${pgH}`,
      '-density', '200', '-units', 'PixelsPerInch',
      outPdfPath
    ], null);
    return (r.code === 0 && fs.existsSync(outPdfPath)) ? outPdfPath : null;
  }

  try {
    const info = await runFilter('pdfinfo', [inputPath], null);
    const outStr = info.stdout.toString('utf8');
    const szMatch = outStr.match(/Page\s+size:\s+([\d.]+)\s+x\s+([\d.]+)/i);
    if (!szMatch) return null;
    const pdfW = parseFloat(szMatch[1]) || 595;
    const pdfH = parseFloat(szMatch[2]) || 842;
    const pdfIsLandscape = pdfW > (pdfH * 1.05);
    const wantLandscape = (orientation === 'landscape');
    if (pdfIsLandscape === wantLandscape) {
      return null;
    }
    const tmpDir = path.join(JOBS_DIR, `norm_${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    const prefix = path.join(tmpDir, 'p');
    const r1 = await runFilter('pdftoppm', ['-png', '-r', '200', inputPath, prefix], null);
    if (r1.code !== 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return null;
    }
    const pages = fs.readdirSync(tmpDir).filter(f => f.endsWith('.png')).sort();
    if (!pages.length) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return null;
    }
    const sheets = [];
    for (const pg of pages) {
      const src = path.join(tmpDir, pg);
      const dst = path.join(tmpDir, `s_${pg}`);
      const r2 = await runFilter('convert', [
        src, '-resize', `${boxW}x${boxH}`,
        '-background', 'white', '-gravity', 'North', '-extent', `${pgW}x${pgH}`,
        dst
      ], null);
      sheets.push(r2.code === 0 && fs.existsSync(dst) ? dst : src);
    }
    const r3 = await runFilter('convert', [...sheets, '-density', '200', '-units', 'PixelsPerInch', outPdfPath], null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return (r3.code === 0 && fs.existsSync(outPdfPath)) ? outPdfPath : null;
  } catch (e) {
    return null;
  }
}

async function detectPdfPageColorPcts(filePath, totalPdfPages) {
  const pctMap = {};
  try {
    const res = await runFilter('gs', ['-q', '-o', '-', '-sDEVICE=inkcov', filePath], null);
    const lines = res.stdout.toString('utf8').split(/\r?\n/).filter(l => l.includes('CMYK'));
    if (lines.length > 0) {
      lines.forEach((line, idx) => {
        const m = line.trim().match(/^([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/);
        if (m) {
          const c = parseFloat(m[1]) || 0;
          const mag = parseFloat(m[2]) || 0;
          const y = parseFloat(m[3]) || 0;
          // Convert CMYK fractions into page color coverage percentage (0..100)
          const pct = Math.min(100, Math.round(Math.max(c, mag, y, (c + mag + y) / 2) * 1000) / 10);
          pctMap[idx + 1] = pct;
        }
      });
      return pctMap;
    }
  } catch (e) {}
  for (let p = 1; p <= totalPdfPages; p++) pctMap[p] = 8;
  return pctMap;
}

async function detectPdfPageColors(filePath, totalPdfPages) {
  const pctMap = await detectPdfPageColorPcts(filePath, totalPdfPages);
  const map = {};
  for (let p = 1; p <= totalPdfPages; p++) {
    map[p] = (pctMap[p] || 0) > COLOR_GRACE_PCT;
  }
  return map;
}

async function detectImageColorPct(filePath) {
  try {
    const res = await runFilter('convert', [
      filePath, '-resize', '200x200>', '-colorspace', 'HSL', '-channel', 'S', '-separate', '+channel',
      '-threshold', '10%', '-format', '%[fx:100*mean]', 'info:'
    ], null);
    const pct = parseFloat(res.stdout.toString('utf8').trim());
    if (Number.isFinite(pct)) return Math.round(pct * 10) / 10;
  } catch (e) {}
  return 12;
}

async function detectImageIsColor(filePath) {
  const pct = await detectImageColorPct(filePath);
  return pct > 0.5;
}

async function countSelectedPages(filePath, ext, pageMode, customPages) {
  const list = await getSelectedPageList(filePath, ext, pageMode, customPages);
  return list.length;
}

const PSRAM_CHUNK_THRESHOLD = 6500000; // 6.5 MB threshold (fits safely inside 7 MB ESP32-S3 PSRAM buffer)



const OFFICE_EXTS = new Set(['.doc', '.docx', '.ppt', '.pptx', '.xls', '.xlsx', '.odt', '.ods', '.odp', '.txt', '.rtf']);

async function sanitizeDocxShapes(inputPath) {
  if (path.extname(inputPath).toLowerCase() !== '.docx') return null;
  const tmpDir = path.join(JOBS_DIR, `docxfix_${crypto.randomBytes(4).toString('hex')}`);
  const patchedDocx = `${tmpDir}.docx`;
  try {
    fs.mkdirSync(tmpDir, { recursive: true });
    const u = await runFilter('unzip', ['-q', inputPath, '-d', tmpDir], null);
    if (u.code !== 0) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return null;
    }
    const docXmlPath = path.join(tmpDir, 'word', 'document.xml');
    if (!fs.existsSync(docXmlPath)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return null;
    }
    const xml = fs.readFileSync(docXmlPath, 'utf8');
    if (!xml.includes('prst="ellipse"') && !xml.includes('prst="roundRect"')) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return null;
    }
    const fixedXml = xml
      .replace(/<a:prstGeom prst="ellipse">/g, '<a:prstGeom prst="rect">')
      .replace(/<a:prstGeom prst="roundRect">/g, '<a:prstGeom prst="rect">');
    fs.writeFileSync(docXmlPath, fixedXml, 'utf8');
    const z = await runFilter('sh', ['-c', `cd "${tmpDir}" && zip -qr "${patchedDocx}" .`], null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (z.code === 0 && fs.existsSync(patchedDocx)) return patchedDocx;
  } catch (e) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
  }
  return null;
}

async function convertOfficeToPdf(inputPath, outDir) {
  let srcPath = inputPath;
  const patchedDocx = await sanitizeDocxShapes(inputPath);
  if (patchedDocx) srcPath = patchedDocx;

  const baseName = path.basename(srcPath, path.extname(srcPath));
  const outPdf = path.join(outDir, `${baseName}.pdf`);
  const res = await runFilter('libreoffice', [
    '--headless', '--norestore', '--nofirststartwizard',
    '-env:UserInstallation=file:///tmp/lo_profile',
    '--convert-to', 'pdf',
    '--outdir', outDir,
    srcPath
  ], null);
  if (patchedDocx && fs.existsSync(patchedDocx)) {
    fs.unlink(patchedDocx, () => {});
  }
  if (fs.existsSync(outPdf)) return outPdf;
  console.error('[LibreOffice] Conversion failed:', res.stderr);
  return null;
}


let lastColorPrintedAt = Date.now();
let keepaliveAlertSent = false;

async function applyPhotocopyFilter(inputPath, ext, outPath) {
  if (ext === '.pdf') {
    const tmpDir = path.join(JOBS_DIR, `scan_${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
      const prefix = path.join(tmpDir, 'p');
      const r1 = await runFilter('pdftoppm', ['-png', '-r', '180', inputPath, prefix], null);
      if (r1.code !== 0) throw new Error('pdftoppm failed');
      const pages = fs.readdirSync(tmpDir).filter(f => f.endsWith('.png')).sort();
      if (!pages.length) throw new Error('No pages rendered');
      const cleaned = [];
      for (const pg of pages) {
        const src = path.join(tmpDir, pg);
        const dst = path.join(tmpDir, `c_${pg}`);
        const r2 = await runFilter('convert', [
          src, '-auto-orient', '-deskew', '40%',
          '(', '+clone', '-blur', '0x22', ')', '-compose', 'Divide_Src', '-composite',
          '-normalize', '-level', '6%,88%', '-sharpen', '0x0.8', dst
        ], null);
        cleaned.push(r2.code === 0 && fs.existsSync(dst) ? dst : src);
      }
      const r3 = await runFilter('convert', [...cleaned, '-quality', '92', outPath], null);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      return r3.code === 0 && fs.existsSync(outPath) ? outPath : null;
    } catch (e) {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
      return null;
    }
  }
  const r = await runFilter('convert', [
    inputPath, '-auto-orient', '-deskew', '40%',
    '(', '+clone', '-blur', '0x22', ')', '-compose', 'Divide_Src', '-composite',
    '-normalize', '-level', '6%,88%', '-sharpen', '0x0.8', outPath
  ], null);
  return r.code === 0 && fs.existsSync(outPath) ? outPath : null;
}

async function cropPdfMargins(inputPdf, outPdf) {
  const tmpDir = path.join(JOBS_DIR, `crop_${crypto.randomBytes(4).toString('hex')}`);
  fs.mkdirSync(tmpDir, { recursive: true });
  try {
    const prefix = path.join(tmpDir, 'p');
    const r1 = await runFilter('pdftoppm', ['-png', '-r', '150', inputPdf, prefix], null);
    if (r1.code !== 0) throw new Error('pdftoppm failed');
    const pages = fs.readdirSync(tmpDir).filter(f => f.endsWith('.png')).sort();
    if (!pages.length) throw new Error('No pages');
    const trimmed = [];
    for (const pg of pages) {
      const src = path.join(tmpDir, pg);
      const dst = path.join(tmpDir, `t_${pg}`);
      const r2 = await runFilter('convert', [
        src, '-fuzz', '3%', '-trim', '+repage', '-bordercolor', 'white', '-border', '12', dst
      ], null);
      trimmed.push(r2.code === 0 && fs.existsSync(dst) ? dst : src);
    }
    const r3 = await runFilter('convert', [...trimmed, '-quality', '92', outPdf], null);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return r3.code === 0 && fs.existsSync(outPdf) ? outPdf : null;
  } catch (e) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    return null;
  }
}

function rewriteShareUrl(rawUrl) {
  let u = String(rawUrl || '').trim();
  let m = u.match(/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return { url: `https://docs.google.com/document/d/${m[1]}/export?format=pdf`, hintName: `google-doc-${m[1].slice(0, 6)}.pdf` };
  m = u.match(/docs\.google\.com\/presentation\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return { url: `https://docs.google.com/presentation/d/${m[1]}/export/pdf`, hintName: `google-slides-${m[1].slice(0, 6)}.pdf` };
  m = u.match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/);
  if (m) return { url: `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=pdf`, hintName: `google-sheet-${m[1].slice(0, 6)}.pdf` };
  m = u.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([a-zA-Z0-9_-]+)/);
  if (m) return { url: `https://drive.google.com/uc?export=download&id=${m[1]}`, hintName: `drive-file-${m[1].slice(0, 6)}` };
  return { url: u, hintName: '' };
}

function isBlockedHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  if (!h || h === 'localhost' || h === '::1' || h.endsWith('.local')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2[0-9]|3[0-1])\./.test(h)) return true;
  return false;
}

function downloadHttpUrl(targetUrl, destPath, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('Too many redirects'));
    let parsed;
    try { parsed = new URL(targetUrl); } catch (e) { return reject(new Error('Invalid URL')); }
    if (!['http:', 'https:'].includes(parsed.protocol)) return reject(new Error('Only http/https URLs allowed'));
    if (isBlockedHost(parsed.hostname)) return reject(new Error('Private/local URLs are not allowed'));
    if (parsed.hostname.includes('accounts.google.com')) {
      return reject(new Error('Link is private — set Google sharing to "Anyone with the link"'));
    }

    const mod = parsed.protocol === 'https:' ? https : require('http');
    const req = mod.get(targetUrl, {
      timeout: 20000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) EpsonPrintRelay/1.0' }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, targetUrl).toString();
        return downloadHttpUrl(nextUrl, destPath, redirects + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`Remote server returned HTTP ${res.statusCode}`));
      }
      let total = 0;
      const ws = fs.createWriteStream(destPath);
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > 25 * 1024 * 1024) {
          req.destroy();
          ws.destroy();
          reject(new Error('Remote file exceeds 25 MB limit'));
        }
      });
      res.pipe(ws);
      ws.on('finish', () => ws.close(() => resolve({
        contentType: String(res.headers['content-type'] || '').toLowerCase(),
        disposition: String(res.headers['content-disposition'] || ''),
        finalUrl: targetUrl
      })));
      ws.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Download timed out')); });
  });
}

async function fetchPublicUrlToPrintable(rawUrl) {
  const { url, hintName } = rewriteShareUrl(rawUrl);
  const tmpRaw = path.join(UPLOADS_DIR, `url_${crypto.randomBytes(6).toString('hex')}`);
  const meta = await downloadHttpUrl(url, tmpRaw);
  const ct = meta.contentType;
  let fname = hintName;
  const cdMatch = meta.disposition.match(/filename\*?=(?:UTF-8'')?["']?([^"';\n]+)/i);
  if (cdMatch && cdMatch[1]) fname = decodeURIComponent(cdMatch[1].trim());
  if (!fname) {
    try { fname = path.basename(new URL(meta.finalUrl).pathname) || 'webpage'; } catch (_) { fname = 'webpage'; }
  }

  let ext = path.extname(fname).toLowerCase();
  if (!ext) {
    if (ct.includes('pdf')) ext = '.pdf';
    else if (ct.includes('png')) ext = '.png';
    else if (ct.includes('jpeg') || ct.includes('jpg')) ext = '.jpg';
    else if (ct.includes('wordprocessingml')) ext = '.docx';
    else if (ct.includes('presentationml')) ext = '.pptx';
    else if (ct.includes('spreadsheetml')) ext = '.xlsx';
    else if (ct.includes('html')) ext = '.html';
    else ext = '.pdf';
    fname += ext;
  }

  const stagedPath = `${tmpRaw}${ext}`;
  fs.renameSync(tmpRaw, stagedPath);

  if (ext === '.html' || ext === '.htm' || ct.includes('text/html')) {
    const sample = fs.readFileSync(stagedPath, 'utf8').slice(0, 4000);
    if (sample.includes('ServiceLogin') || sample.includes('accounts.google.com')) {
      fs.unlink(stagedPath, () => {});
      throw new Error('Link is private — set Google sharing to "Anyone with the link"');
    }
    const convPdf = await convertOfficeToPdf(stagedPath, JOBS_DIR);
    fs.unlink(stagedPath, () => {});
    if (!convPdf) throw new Error('Could not convert webpage to PDF');
    return { filePath: convPdf, fileName: fname.replace(/\.html?$/i, '.pdf'), ext: '.pdf', mime: 'application/pdf' };
  }

  if (OFFICE_EXTS.has(ext)) {
    const convPdf = await convertOfficeToPdf(stagedPath, JOBS_DIR);
    fs.unlink(stagedPath, () => {});
    if (!convPdf) throw new Error('Could not convert Office document to PDF');
    return { filePath: convPdf, fileName: fname.replace(/\.[^.]+$/, '.pdf'), ext: '.pdf', mime: 'application/pdf' };
  }

  const mime = ext === '.pdf' ? 'application/pdf' : (ext === '.png' ? 'image/png' : 'image/jpeg');
  return { filePath: stagedPath, fileName: fname, ext, mime };
}

async function queueKeepaliveJob() {
  const jobId = crypto.randomBytes(6).toString('hex');
  const kaPdf = path.join(JOBS_DIR, `ka_${jobId}.pdf`);
  const outPath = path.join(JOBS_DIR, `${jobId}.prn`);
  const r = await runFilter('convert', [
    '-size', '1240x1754', 'xc:white',
    '-fill', 'cyan', '-draw', 'rectangle 80,60 320,105',
    '-fill', 'magenta', '-draw', 'rectangle 350,60 590,105',
    '-fill', 'yellow', '-draw', 'rectangle 620,60 860,105',
    '-fill', 'black', '-draw', 'rectangle 890,60 1130,105',
    kaPdf
  ], null);
  if (r.code !== 0 || !fs.existsSync(kaPdf)) return null;
  const envVars = { PPD: PPD_PATH, PRINTER: 'epson_l3210', CUPS_SERVERROOT: '/etc/cups' };
  const cupsOpts = ['-o', 'PageSize=A4', '-o', 'media=A4', '-o', 'Ink=COLOR', '-o', 'MediaType=PLAIN_NORMAL', '-o', 'fit-to-page'];
  const optsStr = 'PageSize=A4 media=A4 Ink=COLOR MediaType=PLAIN_NORMAL fit-to-page';
  const rBuf = await renderEscprBuffer({ inputPath: kaPdf, ext: '.pdf', originalName: 'Nozzle_Keepalive.pdf', paper: 'A4', cupsOpts, copies: 1, optsStr, envVars });
  fs.unlink(kaPdf, () => {});
  if (!isValidEscpr(rBuf.finalBuf)) return null;
  fs.writeFileSync(outPath, rBuf.finalBuf);
  const job = {
    id: jobId, uid: 'system_keepalive', userEmail: ADMIN_EMAIL, userName: 'System Keepalive',
    name: 'Nozzle_Keepalive.pdf', source: 'Keepalive', device: 'Auto-Keepalive', ip: 'system',
    colorMode: 'Color', colorSheets: 1, bwSheets: 0, pagesPerCopy: 1, pagesPerSheet: 1,
    copies: 1, totalPages: 1, costBdt: 0, paper: 'A4', orientation: 'portrait', quality: 'PLAIN_NORMAL',
    pageMode: 'all', customPages: '', size: rBuf.finalBuf.length,
    chunks: [{ index: 0, filePath: outPath, size: rBuf.finalBuf.length }], currentChunk: 0,
    status: 'queued', createdAt: new Date().toISOString(), filePath: outPath
  };
  jobs.push(job);
  lastColorPrintedAt = Date.now();
  keepaliveAlertSent = false;
  await saveJobToFirestore(job);
  return job;
}


const RUET_DEPARTMENTS = [
  { code: 'EEE', slug: 'eee', name: 'Electrical & Electronic Engineering' },
  { code: 'CSE', slug: 'cse', name: 'Computer Science & Engineering' },
  { code: 'ECE', slug: 'ece', name: 'Electrical & Computer Engineering' },
  { code: 'ETE', slug: 'ete', name: 'Electronics & Telecommunication Engineering' },
  { code: 'CE', slug: 'ce', name: 'Civil Engineering' },
  { code: 'ME', slug: 'me', name: 'Mechanical Engineering' },
  { code: 'IPE', slug: 'ipe', name: 'Industrial & Production Engineering' },
  { code: 'MSE', slug: 'mse', name: 'Materials Science & Engineering' },
  { code: 'MTE', slug: 'mte', name: 'Mechatronics Engineering' },
  { code: 'CME', slug: 'cme', name: 'Ceramic & Metallurgical Engineering' },
  { code: 'ChE', slug: 'che', name: 'Chemical Engineering' },
  { code: 'BECM', slug: 'becm', name: 'Building Engineering & Construction Management' },
  { code: 'URP', slug: 'urp', name: 'Urban & Regional Planning' },
  { code: 'Arch', slug: 'arch', name: 'Architecture' },
  { code: 'Math', slug: 'math', name: 'Mathematics' },
  { code: 'Phy', slug: 'phy', name: 'Physics' },
  { code: 'Chem', slug: 'chem', name: 'Chemistry' },
  { code: 'Hum', slug: 'hum', name: 'Humanities' },
  { code: 'IICT', slug: 'iict', name: 'Institute of Information and Communication Technology' },
  { code: 'IEES', slug: 'iees', name: 'Institute of Energy and Environmental Studies' }
];

const RUET_FALLBACK_TEACHERS = {
  "EEE": [
    {
      "name": "Ajay Krishno Sarkar",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Abdul Khaleque",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Abu Sadat Md. Sayem",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Dr. G.K.M. Hasanuzzaman",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Faruk Hossain",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Masud Rana",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Rafiqul Islam Sheikh",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Samiul Habib",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Selim Hossain",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Shahidul Islam",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Shamim Anower",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Sohel Rana",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Zahurul Islam Sarkar",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Tanvir Ahmed",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Prof. Dr. Sumaiya Kabir",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "S M Abdur Razzak",
      "designation": "Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Dr. Mohammod Abdul Motin",
      "designation": "Associate Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Alok Kumar Paul",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Belal Hossain",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "kamrun nahar shushama",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Kusum Tara",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md Firoz Mahmud",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md Ilias Rahman",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md Mayenul Islam",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Abdul Malek",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Ahasan Habib",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Arafat Rahman",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Farhamdur Reza",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Mahmudul Hasan",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Mamunur Rashid",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Nuhi-Alamin",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Rashidul Islam",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Razon Chowdhury",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Ruhul Amin Ratul",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Sarwar Hosen",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Tarek Hossein",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Reefat Inum",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Sarjana Shabab",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Shadhon Chandra Mohonta",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Sohani Munteha Hiam",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Subarto Kumar Ghosh",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Sunjidah Hossain",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Sushanto Bosak",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Tasnim Sarker Joyeeta",
      "designation": "Assistant Professor",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Asif Zaman Rizve",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": true
    },
    {
      "name": "Md. Ariful Islam",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Khayrul Islam",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Rakibul Islam",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Md. Roisul Ajom Ruku",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Mst. Nisat Tasnim Sadhona",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Sakib Hossen",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": false
    },
    {
      "name": "Zahid Hossain",
      "designation": "Lecturer",
      "deptCode": "EEE",
      "onLeave": false
    }
  ],
  "CSE": [
    {
      "name": "A H M Sarowar Sattar",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Al Mehedi Hasan",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Nazrul Islam Mondal",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Rabiul Islam",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Shahid Uz Zaman",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Dr. Mir Md. Jahangir Kabir",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Prof. Dr. Boshir Ahmed",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Prof. Dr. Md. Al Mamun",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Professor Dr. Md. Ali Hossain",
      "designation": "Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Dr. Julia Rahman",
      "designation": "Associate Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Arafat Hossain",
      "designation": "Associate Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Rizoan Toufiq",
      "designation": "Associate Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Shyla Afroge",
      "designation": "Associate Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "A. F. M. Minhazur Rahman",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Abu Sayeed",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Barshon Sen",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Biprodip Pal",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Emrana Kabir Hashi",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Farjana Parvin",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Firoz Mahmud",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Mahit Kumar Paul",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Md. Azmain Yakin Srizon",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Md. Farhan Shakib",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Md. Farukuzzaman Faruk",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Md. Nasif Osman Khansur",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Md. Sozib Hossain",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Md. Zahirul Islam",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Mohiuddin Ahmed",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Mumu Aktar",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Nahin Ul Sadad",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "S. M. Mahedy Hasan",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Sadia Zaman Mishu",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Suhrid Shakhar Ghosh",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Syed Tauhid Zuhori",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Utsha Das",
      "designation": "Assistant Professor",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Khaled Zinnurine",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Md Rakibul Haque",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Md. Fahim Faisal",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Md. Mazharul Islam",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Md. Touhidul Islam",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Mohammad Sakif Alam",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "S.M. Shovan",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": true
    },
    {
      "name": "Saniul Islam Anik",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": false
    },
    {
      "name": "Tasmia Jannat",
      "designation": "Lecturer",
      "deptCode": "CSE",
      "onLeave": true
    }
  ],
  "ECE": [
    {
      "name": "Prof. Dr. Md. Anwar Hossain",
      "designation": "Professor",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Abdul Matin",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Fariya Tabassum",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Hafsa Binte Kibria",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Md. Abu Hanif Pramanik",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Md. Faysal Ahamed",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Md. Habibur Rahaman",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Md. Mahabubur Rahman",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Md. Nahiduzzaman",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Md. Omaer Faruq Goni",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Md. Robiul Islam",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Milton Kumar Kundu",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Moloy Kumar Ghosh",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Oishi Jyoti",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Rakibul Hassan",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Sagor Chandro Bakchy",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Tasnim Binte Shawkat",
      "designation": "Assistant Professor",
      "deptCode": "ECE",
      "onLeave": true
    },
    {
      "name": "Mst. Mazeda Noor Tasnim",
      "designation": "Lecturer",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Mst. Nafia Islam Shishir",
      "designation": "Lecturer",
      "deptCode": "ECE",
      "onLeave": false
    },
    {
      "name": "Nadim Reza",
      "designation": "Lecturer",
      "deptCode": "ECE",
      "onLeave": false
    }
  ],
  "ETE": [
    {
      "name": "Dr Md Munjure Mowla",
      "designation": "Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Kamal Hosain",
      "designation": "Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Dr. Mst. Fateha Samad",
      "designation": "Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Dr. Shah Ariful Hoque Chowdhury",
      "designation": "Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Dr. Md Rabiul Hasan",
      "designation": "Associate Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Dr. Tushar Kanti Roy",
      "designation": "Associate Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "A. S. M. Badrudduza",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Yeakub Ali",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Farzana Akter",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Hasan Sarker",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "JANNATUL ROBAIAT MOU",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Md Abu Ismail Siddique",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Md. Aslam Mollah",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Md. Rakib Hossain",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Sham Datto",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Sharaf Tasnim",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Shuvra Prokash Biswas",
      "designation": "Assistant Professor",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Md Tarek Hassan",
      "designation": "Lecturer",
      "deptCode": "ETE",
      "onLeave": true
    },
    {
      "name": "Md. Mahmudul Hasan",
      "designation": "Lecturer",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Md. Rakibul Islam",
      "designation": "Lecturer",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Mohammed Nazmul Islam Nahin",
      "designation": "Lecturer",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Rifa Tabassum Mim",
      "designation": "Lecturer",
      "deptCode": "ETE",
      "onLeave": false
    },
    {
      "name": "Rubaeat Ahammed",
      "designation": "Lecturer",
      "deptCode": "ETE",
      "onLeave": false
    }
  ],
  "CE": [
    {
      "name": "Dr. Abu Sufian Md. Zia Hasan",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Anupam Chowdhury",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Bulbul Ahmed",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. H. M. Rasel",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Abdul Alim",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Abu Sayeed",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Akhtar Hossain",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Kamruzzaman",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Kumruzzaman",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Mahmud Sazzad",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Niamul Bari",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Shafiqul Islam",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Zahanggir Alam",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "NHM Kamrujjaman Serker",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Prof. Dr. Md. Robiul Awall",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Prof. Dr. S. M. Zahurul Islam",
      "designation": "Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Ahmed Hossain",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Atika Hossain Akhi",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Mintu Miah",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "G. M. Harun- Or- Rashid",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Keya Roy",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Mahmud Hasan",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Md Masud Rana",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "MD. MOHAYMINUL ISLAM",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Md. Rafiul Islam",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Md. Sohel Rana",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Miraz Ahamed",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Mithun Chakrabartty",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Sumaya Tabassum",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Zahidul Islam",
      "designation": "Assistant Professor",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Abu Shad",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Atonu Saha",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Briti Ray",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Md Ashraful Imran",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Md. Nobinur Rahman",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": true
    },
    {
      "name": "Md. Rumman Howlader",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Mohammad Ali",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Ragib Noor Srijan",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": false
    },
    {
      "name": "Shraboni Rani Paul",
      "designation": "Lecturer",
      "deptCode": "CE",
      "onLeave": false
    }
  ],
  "ME": [
    {
      "name": "Dr. Barun Kumar Das",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Dr. Md Rabiul Islam Sarker",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Abdul Kader",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Abdur Rahim",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Emdadul Hoque",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Nurul Islam",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Rokunuzzaman",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Shazib Uddin",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Mhia Md. Zaglul Shahadat",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Mohammad Rofiqul Islam",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Mohammad Shahed H K Tushar",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Mohammad U. H. Joardder",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Nirendra Nath Mustafi",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Shahajada Mahmudul Hasan",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Syed Mamun R Rasid",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Wahedul Islam",
      "designation": "Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Asma-Ul-Husna",
      "designation": "Associate Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Dr. Mahadi Hasan Masud",
      "designation": "Associate Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Monjur Mourshed",
      "designation": "Associate Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Tasnuva Tabashhum Choudhury",
      "designation": "Associate Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Abdul mojid parvej",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Jannatul Ferdous",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Dr. Sumaiya Sadika Tuly",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Durjoy Kumar Paul",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Md Saiful Islam",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Md. Bakhtierkhalzi",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Md. Golam Kibria",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Md. Hasibul Hasan Himel",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Mostafa Kamal",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Nahid Hossan",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Md. Riaz Pervez",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Sanowar Hossain",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Miftahul Mobin Chowdhury Shabdik",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Mim Mashrur Ahmed",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Pronob Das",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Raihan Karal",
      "designation": "Assistant Professor",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Asma Akhter",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Easmin Sultana",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "FAZLUR RASHID",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "Kazi Sumaya Islam Payel",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "MD. AL-AMIN",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Mahabur Rahaman",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Rasel Ahmed",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Sajjad Hasan",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Md. Tanjeeb Hossen Akash",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Mohammad Raihan",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    },
    {
      "name": "Oishwarjya Ferdous",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": true
    },
    {
      "name": "SHAH MOHAMMED TAKRIM",
      "designation": "Lecturer",
      "deptCode": "ME",
      "onLeave": false
    }
  ],
  "IPE": [
    {
      "name": "Dr. Md. Asadujjaman",
      "designation": "Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Mohibul Islam",
      "designation": "Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Mosharraf Hossain",
      "designation": "Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Sanowar Hossain",
      "designation": "Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Dr. Shahed Mahmud",
      "designation": "Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Khairun Nahar",
      "designation": "Associate Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Md. Ariful Islam",
      "designation": "Associate Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "SONIA AKHTER",
      "designation": "Associate Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Dr. Md Mashum Billal",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": true
    },
    {
      "name": "Md. Ariful Haque",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Md. Rakibul Islam",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": true
    },
    {
      "name": "Md. Rasel Sarkar",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Md. Sazol Ahmmed",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": true
    },
    {
      "name": "Md. Zahidul Islam",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": true
    },
    {
      "name": "Nusrath Zahan",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": true
    },
    {
      "name": "Toukir Ahmed",
      "designation": "Assistant Professor",
      "deptCode": "IPE",
      "onLeave": true
    },
    {
      "name": "Jannatul Ferdous Mim",
      "designation": "Lecturer",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Md. Limonur Rahman Lingkon",
      "designation": "Lecturer",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Md. Mushiur Rahman",
      "designation": "Lecturer",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "MOMINUL ISLAM",
      "designation": "Lecturer",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Nadim Mahmud",
      "designation": "Lecturer",
      "deptCode": "IPE",
      "onLeave": false
    },
    {
      "name": "Parth Pratim Das Pritam",
      "designation": "Lecturer",
      "deptCode": "IPE",
      "onLeave": false
    }
  ],
  "MSE": [
    {
      "name": "Asrafuzzaman",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": true
    },
    {
      "name": "Ayeman Mazdi Nahin",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": true
    },
    {
      "name": "Dr. Md. Aminul Islam",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": false
    },
    {
      "name": "Maliha Rahman",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": false
    },
    {
      "name": "Md. Anisul Islam",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": true
    },
    {
      "name": "Moumita Tasnim Meem",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": true
    },
    {
      "name": "Pabitro Prosad Mondal",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": false
    },
    {
      "name": "S. M. Nasim Rokon",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": true
    },
    {
      "name": "Umme Salma Mst. Mahmuda",
      "designation": "Assistant Professor",
      "deptCode": "MSE",
      "onLeave": true
    },
    {
      "name": "Abdullah-Al-Mazed Khan",
      "designation": "Lecturer",
      "deptCode": "MSE",
      "onLeave": false
    },
    {
      "name": "Md Aftab Kamal Rohit",
      "designation": "Lecturer",
      "deptCode": "MSE",
      "onLeave": false
    },
    {
      "name": "Md. Al-Riad Tonmoy",
      "designation": "Lecturer",
      "deptCode": "MSE",
      "onLeave": false
    },
    {
      "name": "Md. Rafsan Jani Rudro",
      "designation": "Lecturer",
      "deptCode": "MSE",
      "onLeave": false
    },
    {
      "name": "Ratul Islam Antor",
      "designation": "Lecturer",
      "deptCode": "MSE",
      "onLeave": false
    }
  ],
  "MTE": [
    {
      "name": "Dr. Sajal Kumar Das",
      "designation": "Associate Professor",
      "deptCode": "MTE",
      "onLeave": true
    },
    {
      "name": "Dr. Zinat Tasneem",
      "designation": "Associate Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Md. Firoj Ali",
      "designation": "Associate Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Dr. Dip Kumar Saha",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Md Manirul Islam",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": true
    },
    {
      "name": "Md. Faisal Rahman Badal",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Md. Hafiz Ahamed",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Md. Mehedi Hasan",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": true
    },
    {
      "name": "Md. Robiul Islam",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Prangon Das",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Sarafat Hussain Abhi",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Subrata Kumar Sarker",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Sumaya Ishrat Moyeen",
      "designation": "Assistant Professor",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Md Zunaid Hossen",
      "designation": "Lecturer",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Md. Meraj Ahmed",
      "designation": "Lecturer",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Md. Sakib Hassan Chowdhury",
      "designation": "Lecturer",
      "deptCode": "MTE",
      "onLeave": false
    },
    {
      "name": "Safwat Mukarrama Choudhury",
      "designation": "Lecturer",
      "deptCode": "MTE",
      "onLeave": false
    }
  ],
  "CME": [
    {
      "name": "Dr. Md. Abdullah Al Mahmood",
      "designation": "Professor",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Prof. Dr. Md. Bodiul Islam",
      "designation": "Professor",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Professor Dr. Md. Shamimur Rahman",
      "designation": "Professor",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Rahat Al Hassan",
      "designation": "Associate Professor",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Aungkan sen",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Hasnat Jahan Sumona",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Md. Abdul Kaiyum",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Md. Humayan Kabir",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Md. Jahidul Haque",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Md. Khairul Islam",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Md. Mintu Ali",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Mst. Esmotara Begum",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Mst. Sharmin Mostari",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Shamima Akhter Urmi",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Tasmia Zaman",
      "designation": "Assistant Professor",
      "deptCode": "CME",
      "onLeave": true
    },
    {
      "name": "Md. Estabrak Ahammod Sakib",
      "designation": "Lecturer",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Md. Rakibul Islam Bilash",
      "designation": "Lecturer",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Md. Sidratul Montaha Hossain",
      "designation": "Lecturer",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Redwanul Haque",
      "designation": "Lecturer",
      "deptCode": "CME",
      "onLeave": false
    },
    {
      "name": "Shah Sadia Rahman Joya",
      "designation": "Lecturer",
      "deptCode": "CME",
      "onLeave": false
    }
  ],
  "ChE": [
    {
      "name": "Dr. Mohammad Nurur Rahman",
      "designation": "Associate Professor",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Sajjad Hossain",
      "designation": "Assistant Professor",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Sadia Sattar",
      "designation": "Assistant Professor",
      "deptCode": "ChE",
      "onLeave": true
    },
    {
      "name": "Safat Anam",
      "designation": "Assistant Professor",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Sajib Dey",
      "designation": "Assistant Professor",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Maisa Rahman",
      "designation": "Lecturer",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Md Tariful Islam",
      "designation": "Lecturer",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Mst.Morium khatun",
      "designation": "Lecturer",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Nisat Tasnim Songeeta",
      "designation": "Lecturer",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "RUNA AFROZ RINTU",
      "designation": "Lecturer",
      "deptCode": "ChE",
      "onLeave": false
    },
    {
      "name": "Tanvir Mahtab Anik",
      "designation": "Lecturer",
      "deptCode": "ChE",
      "onLeave": false
    }
  ],
  "BECM": [
    {
      "name": "Aojoy kumar Shuvo",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Ashadul Islam",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": true
    },
    {
      "name": "Faruque Abdullah",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Md. Ashraful Islam",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "MD. LUTFOR RAHMAN",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": true
    },
    {
      "name": "Md. Nur Alam Riad",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Mehedi Hasan",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "RAKIBUL HASAN",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Shayla Sharmin",
      "designation": "Assistant Professor",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Md. Jubaer Hossain",
      "designation": "Lecturer",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "MD. Mehedi Hassan Galib",
      "designation": "Lecturer",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Md. Mustakim",
      "designation": "Lecturer",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Md. Towfik Hassan",
      "designation": "Lecturer",
      "deptCode": "BECM",
      "onLeave": false
    },
    {
      "name": "Showaib Ahmed Chowdhury",
      "designation": "Lecturer",
      "deptCode": "BECM",
      "onLeave": true
    }
  ],
  "URP": [
    {
      "name": "Dr. Md. Abdul Wakil",
      "designation": "Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Mostafizur Rahman",
      "designation": "Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Dr. MST ILME FARIDATUL",
      "designation": "Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Anutosh Das",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": true
    },
    {
      "name": "Dulal Sarker",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Faria Afrin Zinia",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": true
    },
    {
      "name": "Jahid Hasan",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": true
    },
    {
      "name": "Md. Sakib Zubayer",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Md. Shakil Ar Salan",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Muhaiminul Islam",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": true
    },
    {
      "name": "Muhammad Waresul Hassan Nipun",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Nazia Hossain",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": true
    },
    {
      "name": "Sumita Roy",
      "designation": "Assistant Professor",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "HOSSAIN MOHIUDDIN",
      "designation": "Lecturer",
      "deptCode": "URP",
      "onLeave": true
    },
    {
      "name": "Junaid Imam Adib",
      "designation": "Lecturer",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Md. Arshadul Islam",
      "designation": "Lecturer",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "MD. NAIMUR RAHMAN",
      "designation": "Lecturer",
      "deptCode": "URP",
      "onLeave": false
    },
    {
      "name": "Yeasin Ahmead",
      "designation": "Lecturer",
      "deptCode": "URP",
      "onLeave": false
    }
  ],
  "Arch": [
    {
      "name": "Md. Asaduzzaman",
      "designation": "Associate Professor",
      "deptCode": "Arch",
      "onLeave": true
    },
    {
      "name": "Md. Sabbir Ahsan",
      "designation": "Associate Professor",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Farjana Jesmin",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Md Samiul Sabbir Islam",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Md. Nazmul Hoda",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": true
    },
    {
      "name": "Md. Rafsun Jany",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": true
    },
    {
      "name": "Nadia Monzur",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": true
    },
    {
      "name": "Sheikh Hameem",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Tamanna Sultana Swarna",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": true
    },
    {
      "name": "Z H M Monjur Murshed",
      "designation": "Assistant Professor",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Ashiqur Rahman Turjo",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Farah Jamal",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Md Rafsan Zaman",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "MD.EZAJUL ISLAM",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Mohammad Rakibul Islam Anik",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Nabilah Nargis",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Nazia Afrin Trina",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": true
    },
    {
      "name": "Prianka Das",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    },
    {
      "name": "Rabiul Islam Remon",
      "designation": "Lecturer",
      "deptCode": "Arch",
      "onLeave": false
    }
  ],
  "Math": [
    {
      "name": "Dr. Ismot Ara Yeasmin",
      "designation": "Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Alal Hosen",
      "designation": "Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Bellal Hossain",
      "designation": "Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Helal Uddin Molla",
      "designation": "Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Saifur Rahman",
      "designation": "Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Shamsul Alam",
      "designation": "Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Dr. Mohammad Kamrul Hasan",
      "designation": "Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Md. Abdul Alim",
      "designation": "Assistant Professor",
      "deptCode": "Math",
      "onLeave": true
    },
    {
      "name": "Md. Abdur Razzak",
      "designation": "Assistant Professor",
      "deptCode": "Math",
      "onLeave": true
    },
    {
      "name": "Md. Dalim Haque",
      "designation": "Assistant Professor",
      "deptCode": "Math",
      "onLeave": true
    },
    {
      "name": "Md. Nazmul Sharif",
      "designation": "Assistant Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Md. Zahangir Alam",
      "designation": "Assistant Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Mst. Rupale Khatun",
      "designation": "Assistant Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Tamanna Tasnim Prova",
      "designation": "Assistant Professor",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "Md. Zakir Hossain",
      "designation": "Lecturer",
      "deptCode": "Math",
      "onLeave": false
    },
    {
      "name": "MOMINUL ISLAM",
      "designation": "Lecturer",
      "deptCode": "Math",
      "onLeave": false
    }
  ],
  "Phy": [
    {
      "name": "Dr. Md. Abdul Kader Zilani",
      "designation": "Professor",
      "deptCode": "Phy",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Johirul Islam",
      "designation": "Professor",
      "deptCode": "Phy",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Nuruzzaman",
      "designation": "Professor",
      "deptCode": "Phy",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Sazzad Hossain",
      "designation": "Professor",
      "deptCode": "Phy",
      "onLeave": false
    },
    {
      "name": "Md. Abdul Hadi Shah",
      "designation": "Associate Professor",
      "deptCode": "Phy",
      "onLeave": false
    },
    {
      "name": "Al Momin Md. Tanveer Karim",
      "designation": "Assistant Professor",
      "deptCode": "Phy",
      "onLeave": true
    },
    {
      "name": "Md. Abdullah-Al-Mamun",
      "designation": "Assistant Professor",
      "deptCode": "Phy",
      "onLeave": true
    },
    {
      "name": "Md. Ariful Islam",
      "designation": "Assistant Professor",
      "deptCode": "Phy",
      "onLeave": true
    },
    {
      "name": "Md. Jubair",
      "designation": "Assistant Professor",
      "deptCode": "Phy",
      "onLeave": false
    },
    {
      "name": "Md. Rahat Ali",
      "designation": "Assistant Professor",
      "deptCode": "Phy",
      "onLeave": true
    },
    {
      "name": "Md. Sarwar Pervez",
      "designation": "Assistant Professor",
      "deptCode": "Phy",
      "onLeave": true
    },
    {
      "name": "Md. Sajidul Islam",
      "designation": "Lecturer",
      "deptCode": "Phy",
      "onLeave": false
    }
  ],
  "Chem": [
    {
      "name": "Dr. Md. Abbas Ali",
      "designation": "Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Al-Amin-Al-Azadul Islam",
      "designation": "Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Anwar Hossain",
      "designation": "Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Ashraful Alam",
      "designation": "Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Dr. Md. Mayeedul Islam",
      "designation": "Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Dr. Tarun Kumar Pal",
      "designation": "Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Dr. Jewel Hossen",
      "designation": "Associate Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Dr. Mst. Nahid Farha",
      "designation": "Associate Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Aktarun Nahar",
      "designation": "Assistant Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Md. Shamsul Alam",
      "designation": "Assistant Professor",
      "deptCode": "Chem",
      "onLeave": true
    },
    {
      "name": "Siddhartha Sankar Saha",
      "designation": "Assistant Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Sultana Razia",
      "designation": "Assistant Professor",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "MD. AHAD ALI",
      "designation": "Lecturer",
      "deptCode": "Chem",
      "onLeave": false
    },
    {
      "name": "Omeo Kumar Ghosh",
      "designation": "Lecturer",
      "deptCode": "Chem",
      "onLeave": false
    }
  ],
  "Hum": [
    {
      "name": "Dr. Kaniz Fatema",
      "designation": "Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Dr. Saila Ahmed",
      "designation": "Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Md. Abu Bokar Siddique",
      "designation": "Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Abdulla-All-Mijan",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Ahsan Habib",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Dr. Tahmina Khatun",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Kashfia Reza Tonni",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Md Sayeed Anwar",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": true
    },
    {
      "name": "Md. Golam Mostakim",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Mohammad Didar Hossain",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Mohammad Harun Or Rashid",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": true
    },
    {
      "name": "Monira Parvin Kona",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Mst. Mitu Pervin",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Shoaib Islam",
      "designation": "Assistant Professor",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Md.Muhib Ahsan Chowdhury",
      "designation": "Lecturer",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "Safia Ishrak",
      "designation": "Lecturer",
      "deptCode": "Hum",
      "onLeave": false
    },
    {
      "name": "TAHRINA TANZIM TITHI",
      "designation": "Lecturer",
      "deptCode": "Hum",
      "onLeave": false
    }
  ],
  "IICT": [
    {
      "name": "Afsana Afrin",
      "designation": "Assistant Professor",
      "deptCode": "IICT",
      "onLeave": false
    },
    {
      "name": "Md. Ibrahim",
      "designation": "Assistant Professor",
      "deptCode": "IICT",
      "onLeave": false
    },
    {
      "name": "Md. Shoaib Akther",
      "designation": "Assistant Professor",
      "deptCode": "IICT",
      "onLeave": true
    }
  ],
  "IEES": [
    {
      "name": "Mst. Farzana Khatun",
      "designation": "Assistant Professor",
      "deptCode": "IEES",
      "onLeave": false
    },
    {
      "name": "Robel Ahmed",
      "designation": "Assistant Professor",
      "deptCode": "IEES",
      "onLeave": false
    },
    {
      "name": "Md. Rejuan Ahmed",
      "designation": "Lecturer",
      "deptCode": "IEES",
      "onLeave": false
    }
  ]
};

let ruetTeacherCache = { byDept: {}, all: [], fetchedAt: 0 };

function fetchHtmlText(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 4) return reject(new Error('Too many redirects'));
    const req = https.get(url, {
      timeout: 12000,
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) RUETCoverFetcher/1.0' }
    }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        const nextUrl = new URL(res.headers.location, url).toString();
        return fetchHtmlText(nextUrl, redirects + 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      let html = '';
      res.on('data', d => { html += d.toString('utf8'); });
      res.on('end', () => resolve(html));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

function resolveDeptCodeFromString(rawDeptStr, fallbackCode = 'EEE') {
  const s = String(rawDeptStr || '').trim().toLowerCase().replace(/&amp;/g, '&');
  if (!s) return fallbackCode;
  for (const d of RUET_DEPARTMENTS) {
    if (d.code.toLowerCase() === s || d.slug.toLowerCase() === s) return d.code;
  }
  for (const d of RUET_DEPARTMENTS) {
    const nm = d.name.toLowerCase();
    if (s === nm || s.includes(nm) || nm.includes(s)) return d.code;
  }
  return fallbackCode;
}

function parseRuetTeacherListTableHtml(html) {
  const byDept = {};
  const all = [];
  const seen = new Set();
  const rowMatches = String(html || '').match(/<tr[\s\S]*?<\/tr>/gi) || [];
  const desigExactRe = /^(Professor|Associate Professor|Assistant Professor|Lecturer)$/i;

  for (const rowHtml of rowMatches) {
    const cellMatches = rowHtml.match(/<td[\s\S]*?<\/td>/gi);
    if (!cellMatches || cellMatches.length < 6) continue;
    const cells = cellMatches.map(c =>
      c.replace(/<[^>]+>/g, ' ')
       .replace(/&amp;/g, '&')
       .replace(/&nbsp;/g, ' ')
       .replace(/&#39;/g, "'")
       .replace(/\s+/g, ' ')
       .trim()
    );
    // In https://www.ruet.ac.bd/teacher_list:
    // cells[0]=S.L, cells[1]=Image, cells[2]=Name(en), cells[3]=Name(bn), cells[4]=Designation, cells[5]=Department, cells[8]=Status
    let desigIdx = cells.findIndex(c => desigExactRe.test(c));
    if (desigIdx < 2 || (desigIdx + 1) >= cells.length) continue;
    const designation = cells[desigIdx];
    const rawDept = cells[desigIdx + 1];
    const name = cells[2] || cells[desigIdx - 2] || '';
    const rowText = cells.slice(desigIdx + 2).join(' ');
    if (/\bretired\b/i.test(rowText)) continue;
    const onLeave = /\bon\s+leave\b/i.test(rowText) || /\bstudy\s+leave\b/i.test(rowText);
    const deptCode = resolveDeptCodeFromString(rawDept, '');
    if (!name || name.length < 3 || !deptCode) continue;
    const key = `${deptCode}:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { name, designation, deptCode, onLeave };
    if (!byDept[deptCode]) byDept[deptCode] = [];
    byDept[deptCode].push(entry);
    all.push(entry);
  }
  return { byDept, all };
}

function parseRuetTeachersHtml(html, defaultDeptCode = 'EEE') {
  // First check if this is the master table page (https://www.ruet.ac.bd/teacher_list)
  if (String(html || '').includes('All Teachers List') || String(html || '').includes('Name(en)')) {
    const tblParsed = parseRuetTeacherListTableHtml(html);
    if (tblParsed.all.length > 50) return tblParsed;
  }

  const activePart = String(html || '').split(/Retired\s+Faculty/i)[0];
  const plain = activePart
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, '\n')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/&#39;/g, "'");
  const lines = plain.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const byDept = {};
  const all = [];
  const seen = new Set();
  const desigDeptOfRe = /^(Professor|Associate Professor|Assistant Professor|Lecturer)\s+Dept\.\s+of\s+([A-Za-z]+)/i;
  const desigFullDeptRe = /^(Professor|Associate Professor|Assistant Professor|Lecturer)\s+(.+)$/i;

  for (let i = 1; i < lines.length; i++) {
    let designation = null;
    let deptCode = null;
    const m1 = lines[i].match(desigDeptOfRe);
    if (m1) {
      designation = m1[1];
      deptCode = resolveDeptCodeFromString(m1[2], defaultDeptCode);
    } else {
      const m2 = lines[i].match(desigFullDeptRe);
      if (m2) {
        const tail = m2[2].trim();
        if (!/^\(?\d+\)?$/.test(tail) && !/Associate Director/i.test(tail)) {
          const matchedDept = RUET_DEPARTMENTS.find(d => {
            const nm = d.name.toLowerCase();
            const tl = tail.toLowerCase();
            return tl === nm || tl.includes(nm) || nm.includes(tl);
          });
          if (matchedDept) {
            designation = m2[1];
            deptCode = matchedDept.code;
          }
        }
      }
    }
    if (!designation || !deptCode) continue;

    let name = lines[i - 1];
    let onLeave = false;
    if (/^on\s+leave$/i.test(name) && i >= 2) {
      onLeave = true;
      name = lines[i - 2];
    } else if (i >= 2 && /^on\s+leave$/i.test(lines[i - 2])) {
      onLeave = true;
    }
    if (!name || name.length < 3 || /^(Professor|Associate|Assistant|Lecturer|Retired|Vice-Chancellor|Head|Search|Designation|PhD)/i.test(name)) continue;
    const key = `${deptCode}:${name.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = { name, designation, deptCode, onLeave };
    if (!byDept[deptCode]) byDept[deptCode] = [];
    byDept[deptCode].push(entry);
    all.push(entry);
  }
  return { byDept, all };
}

function buildCompleteTeacherMap(liveByDept = {}) {
  const byDept = {};
  const all = [];
  const seenAll = new Set();
  for (const d of RUET_DEPARTMENTS) {
    const code = d.code;
    byDept[code] = [];
    const seenDept = new Set();
    const liveList = Array.isArray(liveByDept[code]) ? liveByDept[code] : [];
    const fbList = Array.isArray(RUET_FALLBACK_TEACHERS[code]) ? RUET_FALLBACK_TEACHERS[code] : [];
    for (const t of [...liveList, ...fbList]) {
      if (!t || !t.name) continue;
      const k = t.name.trim().toLowerCase();
      if (seenDept.has(k)) continue;
      seenDept.add(k);
      const entry = { name: t.name.trim(), designation: t.designation || 'Faculty Member', deptCode: code, onLeave: Boolean(t.onLeave) };
      byDept[code].push(entry);
      const gk = `${code}:${k}`;
      if (!seenAll.has(gk)) {
        seenAll.add(gk);
        all.push(entry);
      }
    }
  }
  return { byDept, all };
}

async function getRuetTeachersForDept(deptParam, forceRefresh = false) {
  const isAll = String(deptParam || '').toUpperCase() === 'ALL';
  const deptObj = RUET_DEPARTMENTS.find(d =>
    d.slug === String(deptParam || '').toLowerCase() || d.code.toLowerCase() === String(deptParam || '').toLowerCase()
  ) || RUET_DEPARTMENTS[0];
  const ttlMs = 24 * 60 * 60 * 1000;
  const now = Date.now();

  if (!ruetTeacherCache.all || ruetTeacherCache.all.length === 0) {
    const initMap = buildCompleteTeacherMap({});
    ruetTeacherCache = { byDept: initMap.byDept, all: initMap.all, fetchedAt: 0 };
  }

  if (!forceRefresh && ruetTeacherCache.fetchedAt && (now - ruetTeacherCache.fetchedAt) < ttlMs) {
    const cached = isAll ? ruetTeacherCache.all : (ruetTeacherCache.byDept[deptObj.code] || []);
    if (cached.length) return { dept: deptObj, teachers: cached, allTeachers: ruetTeacherCache.all, byDept: ruetTeacherCache.byDept, source: 'cache' };
  }

  const urls = [
    'https://www.ruet.ac.bd/teacher_list',
    `https://www.${deptObj.slug}.ruet.ac.bd/teacher_list`,
    `https://www.${deptObj.slug}.ruet.ac.bd/teacher`
  ];
  const mergedLiveByDept = { ...ruetTeacherCache.byDept };
  let liveFetched = false;
  for (const u of urls) {
    try {
      const html = await fetchHtmlText(u);
      const parsed = parseRuetTeachersHtml(html, deptObj.code);
      if (parsed.all.length > 0) {
        liveFetched = true;
        for (const [k, list] of Object.entries(parsed.byDept)) {
          if (!mergedLiveByDept[k]) mergedLiveByDept[k] = [];
          const existing = new Set(mergedLiveByDept[k].map(t => t.name.toLowerCase()));
          for (const item of list) {
            if (!existing.has(item.name.toLowerCase())) {
              mergedLiveByDept[k].push(item);
              existing.add(item.name.toLowerCase());
            }
          }
        }
        if (parsed.all.length > 200) break; // Master teacher_list loaded all 426+ active teachers
      }
    } catch (_) {}
  }

  const complete = buildCompleteTeacherMap(mergedLiveByDept);
  ruetTeacherCache = { byDept: complete.byDept, all: complete.all, fetchedAt: liveFetched ? now : (ruetTeacherCache.fetchedAt || now) };
  const list = isAll ? ruetTeacherCache.all : (ruetTeacherCache.byDept[deptObj.code] || []);
  return {
    dept: deptObj,
    teachers: list,
    allTeachers: ruetTeacherCache.all,
    byDept: ruetTeacherCache.byDept,
    source: liveFetched ? 'live' : 'fallback'
  };
}

function xmlEsc(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function wrapTextLines(text, maxChars) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines = [];
  let cur = words[0];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if ((cur.length + 1 + w.length) <= maxChars) {
      cur += ' ' + w;
    } else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  return lines.slice(0, 4);
}

function formatCoverDate(rawDate) {
  if (!rawDate) return '';
  const m = String(rawDate).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(rawDate);
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const d = parseInt(m[3], 10);
  const mo = months[Math.max(0, Math.min(11, parseInt(m[2], 10) - 1))];
  return `${d} ${mo} ${m[1]}`;
}

async function generateRuetCoverPdf(meta, outPdfPath) {
  const assetsDir = path.join(__dirname, 'assets');
  const mottoB64 = fs.existsSync(path.join(assetsDir, 'ruet_motto.png'))
    ? fs.readFileSync(path.join(assetsDir, 'ruet_motto.png')).toString('base64')
    : '';
  const crestB64 = fs.existsSync(path.join(assetsDir, 'ruet_crest.png'))
    ? fs.readFileSync(path.join(assetsDir, 'ruet_crest.png')).toString('base64')
    : '';

  const isLab = String(meta.coverType || 'lab').toLowerCase() !== 'assignment';
  const deptObj = RUET_DEPARTMENTS.find(d =>
    d.code.toLowerCase() === String(meta.deptCode || 'EEE').toLowerCase() ||
    d.slug === String(meta.deptCode || 'eee').toLowerCase()
  ) || RUET_DEPARTMENTS[0];
  const deptName = meta.deptName || deptObj.name;
  const teacherDeptObj = RUET_DEPARTMENTS.find(d =>
    d.code.toLowerCase() === String(meta.teacherDept || deptObj.code).toLowerCase()
  ) || deptObj;
  const teacherDeptLines = wrapTextLines(`Dept. of ${teacherDeptObj.name}, RUET`, 34);

  const noLabel = isLab ? 'Experiment No.' : 'Assignment No.';
  const titleLabel = isLab ? 'Experiment Title' : 'Assignment Title';
  const titleLines = wrapTextLines(meta.expTitle || '', 44);
  const titleTspans = titleLines.map((ln, idx) =>
    `<text x="221.04" y="${(458.5 + idx * 21.5).toFixed(1)}" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000">${xmlEsc(ln)}</text>`
  ).join('\n  ');

  const subByLines = [
    meta.studentName || '',
    meta.studentRoll ? `Roll: ${meta.studentRoll}` : '',
    meta.studentSection ? `Section: ${meta.studentSection}` : '',
    meta.studentGroup ? `Group: ${meta.studentGroup}` : '',
    meta.studentSeries ? `Series: ${meta.studentSeries}` : ''
  ].filter(Boolean);
  const subBySvg = subByLines.map((ln, idx) =>
    `<text x="85.04" y="${(577 + idx * 21.5).toFixed(1)}" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000">${xmlEsc(ln)}</text>`
  ).join('\n  ');

  const subToLines = [
    meta.teacherName || '',
    meta.teacherDesignation || '',
    ...teacherDeptLines
  ].filter(Boolean);
  const subToSvg = subToLines.map((ln, idx) =>
    `<text x="320.16" y="${(577 + idx * 21.5).toFixed(1)}" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000">${xmlEsc(ln)}</text>`
  ).join('\n  ');

  const expDateStr = formatCoverDate(meta.expDate);
  const subDateStr = formatCoverDate(meta.subDate);
  let dateSvg = '';
  if (isLab && expDateStr) {
    dateSvg += `<text x="85.04" y="741" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000"><tspan font-weight="bold">Date of Experiment :</tspan> ${xmlEsc(expDateStr)}</text>\n  `;
    dateSvg += `<text x="85.04" y="764.5" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000"><tspan font-weight="bold">Date of Submission :</tspan> ${xmlEsc(subDateStr)}</text>`;
  } else {
    dateSvg += `<text x="85.04" y="758" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000"><tspan font-weight="bold">Date of Submission :</tspan> ${xmlEsc(subDateStr)}</text>`;
  }

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="595.28pt" height="841.89pt" viewBox="0 0 595.28 841.89">
  <rect width="595.28" height="841.89" fill="#ffffff"/>
  ${mottoB64 ? `<image x="236.64" y="72" width="122" height="11.3" href="data:image/png;base64,${mottoB64}"/>` : `<text x="297.64" y="84" font-family="Liberation Serif, serif" font-size="11" font-style="italic" text-anchor="middle">Heaven's Light is Our Guide</text>`}
  <text x="304" y="133" font-family="Liberation Serif, Times New Roman, serif" font-size="18.2" fill="#000000" text-anchor="middle">Rajshahi University of Engineering &amp; Technology</text>
  ${crestB64 ? `<image x="252.64" y="160" width="90" height="104" href="data:image/png;base64,${crestB64}"/>` : ''}
  <text x="304" y="306" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000" text-anchor="middle">Department of ${xmlEsc(deptName)}</text>
  <text x="304" y="360" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000" text-anchor="middle">Course No.: ${xmlEsc(meta.courseNo || '')}</text>
  <text x="304" y="381.4" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000" text-anchor="middle">Course Title: ${xmlEsc(meta.courseTitle || '')}</text>

  <text x="85.04" y="435" font-family="Liberation Serif, Times New Roman, serif" font-size="16" font-weight="bold" fill="#000000">${xmlEsc(noLabel)}</text>
  <text x="210.38" y="435" font-family="Liberation Serif, Times New Roman, serif" font-size="16" font-weight="bold" fill="#000000">:</text>
  <text x="221.04" y="435" font-family="Liberation Serif, Times New Roman, serif" font-size="16" fill="#000000">${xmlEsc(meta.expNo || '')}</text>

  <text x="85.04" y="458.5" font-family="Liberation Serif, Times New Roman, serif" font-size="16" font-weight="bold" fill="#000000">${xmlEsc(titleLabel)}</text>
  <text x="210.38" y="458.5" font-family="Liberation Serif, Times New Roman, serif" font-size="16" font-weight="bold" fill="#000000">:</text>
  ${titleTspans}

  <text x="85.04" y="555" font-family="Liberation Serif, Times New Roman, serif" font-size="16" font-weight="bold" text-decoration="underline" fill="#000000">Submitted by:</text>
  ${subBySvg}

  <text x="320.16" y="555" font-family="Liberation Serif, Times New Roman, serif" font-size="16" font-weight="bold" text-decoration="underline" fill="#000000">Submitted to:</text>
  ${subToSvg}

  ${dateSvg}
</svg>`;

  const baseName = path.basename(outPdfPath, '.pdf');
  const outDir = path.dirname(outPdfPath);
  const svgPath = path.join(outDir, `${baseName}.svg`);
  fs.writeFileSync(svgPath, svg, 'utf8');
  await runFilter('libreoffice', [
    '--headless', '--norestore', '--nofirststartwizard',
    '-env:UserInstallation=file:///tmp/lo_profile',
    '--convert-to', 'pdf',
    '--outdir', outDir,
    svgPath
  ], null);
  fs.unlink(svgPath, () => {});
  return fs.existsSync(outPdfPath) ? outPdfPath : null;
}

async function prependCoverToDocument(coverPdfPath, docPath, ext, outMergedPdf) {
  let docPdf = docPath;
  let cleanupDocPdf = false;
  if (ext !== '.pdf') {
    docPdf = `${docPath}_img.pdf`;
    const r = await runFilter('convert', [docPath, '-auto-orient', docPdf], null);
    if (r.code !== 0 || !fs.existsSync(docPdf)) return null;
    cleanupDocPdf = true;
  }
  const r2 = await runFilter('pdfunite', [coverPdfPath, docPdf, outMergedPdf], null);
  if (cleanupDocPdf && fs.existsSync(docPdf)) fs.unlink(docPdf, () => {});
  return r2.code === 0 && fs.existsSync(outMergedPdf) ? outMergedPdf : null;
}

async function convertAnyToPdf(filePath, ext, paper = 'A4', orientation = 'portrait') {
  if (ext === '.pdf') return { pdfPath: filePath, isTemp: false };
  if (OFFICE_EXTS.has(ext)) {
    const conv = await convertOfficeToPdf(filePath, JOBS_DIR);
    return conv ? { pdfPath: conv, isTemp: true } : null;
  }
  const outPdf = path.join(JOBS_DIR, `imgpdf_${crypto.randomBytes(5).toString('hex')}.pdf`);
  const normOk = await normalizeToPaperSheet({ inputPath: filePath, ext, paper, orientation, outPdfPath: outPdf });
  if (normOk) return { pdfPath: normOk, isTemp: true };
  const r = await runFilter('convert', [filePath, '-auto-orient', outPdf], null);
  return (r.code === 0 && fs.existsSync(outPdf)) ? { pdfPath: outPdf, isTemp: true } : null;
}

async function mergeUploadedFilesToPdf(fileEntries, paper = 'A4', orientation = 'portrait') {
  const tempPdfs = [];
  const pdfList = [];
  try {
    for (const entry of fileEntries) {
      const c = await convertAnyToPdf(entry.path, entry.ext, paper, orientation);
      if (!c || !c.pdfPath || !fs.existsSync(c.pdfPath)) {
        throw new Error(`Could not convert "${entry.originalName}" to PDF`);
      }
      pdfList.push(c.pdfPath);
      if (c.isTemp) tempPdfs.push(c.pdfPath);
    }
    if (pdfList.length === 1) {
      return { mergedPath: pdfList[0], isTemp: tempPdfs.includes(pdfList[0]), extraTemps: tempPdfs.filter(p => p !== pdfList[0]) };
    }
    const mergedOut = path.join(JOBS_DIR, `merged_${crypto.randomBytes(6).toString('hex')}.pdf`);
    const uRes = await runFilter('pdfunite', [...pdfList, mergedOut], null);
    for (const tp of tempPdfs) {
      if (fs.existsSync(tp)) fs.unlink(tp, () => {});
    }
    if (uRes.code !== 0 || !fs.existsSync(mergedOut)) {
      throw new Error('Failed to merge documents with pdfunite');
    }
    return { mergedPath: mergedOut, isTemp: true, extraTemps: [] };
  } catch (err) {
    for (const tp of tempPdfs) {
      if (fs.existsSync(tp)) fs.unlink(tp, () => {});
    }
    throw err;
  }
}

async function composePresetPdf({ inputPath, ext, backPath, preset, passportCopies = 5, paper, orientation, outPdfPath }) {
  // 300 DPI page dimensions
  const dims300 = {
    A4: [2480, 3508],
    A5: [1748, 2480],
    Letter: [2550, 3300]
  };
  let [pgW, pgH] = dims300[paper] || dims300.A4;
  if (orientation === 'landscape') {
    const tmp = pgW; pgW = pgH; pgH = tmp;
  }

  const tempFiles = [];
  const toPng = async (srcPath, srcExt, pageNum, tag) => {
    if (srcExt === '.pdf') {
      const prefix = `${inputPath}_${tag}`;
      await runFilter('pdftoppm', ['-png', '-r', '300', '-f', String(pageNum), '-l', String(pageNum), srcPath, prefix], null);
      const candidates = fs.readdirSync(path.dirname(prefix)).filter(f => f.startsWith(path.basename(prefix)) && f.endsWith('.png'));
      if (candidates.length > 0) {
        const p = path.join(path.dirname(prefix), candidates[0]);
        tempFiles.push(p);
        return p;
      }
      return null;
    }
    return srcPath;
  };

  try {
    const frontImg = await toPng(inputPath, ext, 1, 'front');
    if (!frontImg) return false;

    if (preset === 'id_card') {
      // Standard CR80 ID card at 300 DPI: 85.6mm x 54mm = 1011 x 638 px
      const cardW = 1011, cardH = 638;
      let backImg = null;
      if (backPath && fs.existsSync(backPath)) {
        const bExt = path.extname(backPath).toLowerCase() || '.png';
        backImg = await toPng(backPath, bExt, 1, 'back');
      } else if (ext === '.pdf') {
        backImg = await toPng(inputPath, ext, 2, 'back2');
      }

      const fCard = `${inputPath}_fcard.png`;
      tempFiles.push(fCard);
      await runFilter('convert', [
        frontImg, '-auto-orient', '-resize', `${cardW}x${cardH}!`,
        '-bordercolor', '#cbd5e1', '-border', '2', fCard
      ], null);

      const args = ['-size', `${pgW}x${pgH}`, 'xc:white'];
      if (backImg && fs.existsSync(backImg)) {
        const bCard = `${inputPath}_bcard.png`;
        tempFiles.push(bCard);
        await runFilter('convert', [
          backImg, '-auto-orient', '-resize', `${cardW}x${cardH}!`,
          '-bordercolor', '#cbd5e1', '-border', '2', bCard
        ], null);

        if (orientation === 'landscape') {
          const gap = 80;
          const x1 = Math.round((pgW - (cardW * 2 + gap)) / 2);
          const x2 = x1 + cardW + gap;
          const y = Math.round((pgH - cardH) / 2);
          args.push(fCard, '-geometry', `+${x1}+${y}`, '-composite');
          args.push(bCard, '-geometry', `+${x2}+${y}`, '-composite');
        } else {
          const gap = 80;
          const x = Math.round((pgW - cardW) / 2);
          const y1 = Math.round((pgH - (cardH * 2 + gap)) / 2);
          const y2 = y1 + cardH + gap;
          args.push(fCard, '-geometry', `+${x}+${y1}`, '-composite');
          args.push(bCard, '-geometry', `+${x}+${y2}`, '-composite');
        }
      } else {
        const x = Math.round((pgW - cardW) / 2);
        const y = Math.round((pgH - cardH) / 2);
        args.push(fCard, '-geometry', `+${x}+${y}`, '-composite');
      }
      const pdfArgs = [...args, '-density', '300', '-units', 'PixelsPerInch', outPdfPath];
      const res = await runFilter('convert', pdfArgs, null);
      if (fs.existsSync(outPdfPath) && res.code === 0) return outPdfPath;
      console.error('[Preset] ID card PDF failed:', res.stderr);
      const outPng = outPdfPath.replace(/\.pdf$/i, '.png');
      const pngRes = await runFilter('convert', [...args, '-density', '300', '-units', 'PixelsPerInch', outPng], null);
      if (fs.existsSync(outPng) && pngRes.code === 0) return outPng;
      console.error('[Preset] ID card PNG failed:', pngRes.stderr);
      return null;
    }

    if (preset === 'passport' || preset === 'passport_4' || preset === 'passport_8') {
      // Row-by-row from top-left: 5 columns x 6 rows on A4 portrait (448x548 px @ 300 DPI)
      const photoW = 448, photoH = 548, gap = 16, margin = 60;
      const count = Math.max(5, Math.min(60, parseInt(passportCopies || '5', 10) || 5));
      const cols = Math.max(1, Math.floor((pgW - 2 * margin + gap) / (photoW + gap)));
      const rowsPerPage = Math.max(1, Math.floor((pgH - 2 * margin + gap) / (photoH + gap)));
      const perPage = cols * rowsPerPage;

      const tile = `${inputPath}_pp.png`;
      tempFiles.push(tile);
      await runFilter('convert', [
        frontImg, '-auto-orient', '-resize', `${photoW}x${photoH}^`,
        '-gravity', 'center', '-extent', `${photoW}x${photoH}`,
        '-bordercolor', '#cbd5e1', '-border', '2', tile
      ], null);

      const numSheets = Math.ceil(count / perPage);
      const sheetPngs = [];
      for (let sh = 0; sh < numSheets; sh++) {
        const startIdx = sh * perPage;
        const endIdx = Math.min(count, startIdx + perPage);
        const sheetPng = `${inputPath}_ppsh${sh}.png`;
        tempFiles.push(sheetPng);
        const args = ['-size', `${pgW}x${pgH}`, 'xc:white'];
        for (let idx = startIdx; idx < endIdx; idx++) {
          const localIdx = idx - startIdx;
          const r = Math.floor(localIdx / cols);
          const c = localIdx % cols;
          const x = margin + c * (photoW + gap);
          const y = margin + r * (photoH + gap);
          args.push(tile, '-geometry', `+${x}+${y}`, '-composite');
        }
        args.push(sheetPng);
        const r1 = await runFilter('convert', args, null);
        if (r1.code !== 0 || !fs.existsSync(sheetPng)) return false;
        sheetPngs.push(sheetPng);
      }

      const res = await runFilter('convert', [...sheetPngs, '-density', '300', '-units', 'PixelsPerInch', outPdfPath], null);
      if (fs.existsSync(outPdfPath) && res.code === 0) return outPdfPath;
      console.error('[Preset] Passport PDF failed:', res.stderr);
      if (sheetPngs.length === 1) {
        const outPng = outPdfPath.replace(/\.pdf$/i, '.png');
        fs.copyFileSync(sheetPngs[0], outPng);
        return outPng;
      }
      return null;
    }
    return false;
  } finally {
    for (const tf of tempFiles) {
      if (fs.existsSync(tf)) fs.unlink(tf, () => {});
    }
  }
}

async function renderEscprBuffer({ inputPath, ext, originalName, paper, cupsOpts, copies, optsStr, envVars }) {
  const a1 = await runFilter('cupsfilter', [
    '-e', '-p', PPD_PATH, '-d', 'epson_l3210', '-m', 'printer/foo',
    ...cupsOpts, '-o', `copies=${copies}`, inputPath
  ], null, envVars);

  let finalBuf = a1.stdout;
  let diagLog = `A1(cupsfilter -e): ${describeHeader(a1.stdout)} err=[${a1.stderr.trim()}]`;

  if (!isValidEscpr(finalBuf)) {
    const a2Ras = await runFilter('cupsfilter', [
      '-p', PPD_PATH, '-m', 'application/vnd.cups-raster', ...cupsOpts, inputPath
    ], null, envVars);

    diagLog += ` | A2-Raster: ${describeHeader(a2Ras.stdout)}`;
    let rasterBuf = a2Ras.stdout;

    if (!rasterBuf || rasterBuf.length < 64) {
      let pdfPath = inputPath;
      if (ext !== '.pdf') {
        pdfPath = `${inputPath}.pdf`;
        await runFilter('convert', [inputPath, '-page', paper, pdfPath], null);
      }
      const gsRas = await runFilter('gs', [
        '-q', '-dNOPAUSE', '-dBATCH', '-dSAFER',
        '-sDEVICE=cups', '-r360x360', `-sPAPERSIZE=${paper.toLowerCase()}`,
        '-dcupsColorSpace=1', '-dcupsBitsPerColor=8', '-dcupsColorOrder=0',
        '-sOutputFile=-', pdfPath
      ], null, envVars);
      if (pdfPath !== inputPath) fs.unlink(pdfPath, () => {});
      rasterBuf = gsRas.stdout;
      diagLog += ` | A3-GS-Raster: ${describeHeader(rasterBuf)} err=[${gsRas.stderr.trim()}]`;
    }

    if (rasterBuf && rasterBuf.length >= 64) {
      const wrapRes = await runFilter(
        '/usr/lib/cups/filter/epson-escpr-wrapper',
        ['1', 'root', originalName, String(copies), optsStr],
        rasterBuf, envVars
      );
      finalBuf = wrapRes.stdout;
      diagLog += ` | Wrapper: ${describeHeader(finalBuf)} err=[${wrapRes.stderr.trim()}]`;
    }
  }
  return { finalBuf, diagLog };
}

async function upsertUserOnLogin(user, devInfo) {
  const prevU = dbCache.users[user.uid] || {};
  const isAuth = user.isAdmin ? true : Boolean(prevU.authorized);
  dbCache.users[user.uid] = {
    ...prevU,
    uid: user.uid,
    email: user.email,
    name: user.name,
    role: user.isAdmin ? 'admin' : 'user',
    authorized: isAuth,
    lastDevice: devInfo.device,
    lastIp: devInfo.ip
  };
  if (!db) return;
  try {
    await db.collection('users').doc(user.uid).set({
      uid: user.uid,
      email: user.email,
      name: user.name,
      role: user.isAdmin ? 'admin' : 'user',
      lastDevice: devInfo.device,
      lastIp: devInfo.ip,
      lastSeen: admin.firestore.FieldValue.serverTimestamp()
    }, { merge: true });
  } catch (err) {
    console.error('[Firestore] Upsert user failed:', err.message);
  }
}

async function saveJobToFirestore(job) {
  cacheUpsertJob({
    id: job.id,
    uid: job.uid,
    userEmail: job.userEmail,
    userName: job.userName,
    name: job.name,
    source: job.source,
    device: job.device,
    colorMode: job.colorMode,
    totalPages: job.totalPages,
    costBdt: job.costBdt,
    status: job.status,
    createdAt: job.createdAt
  });
  if (!db) return;
  try {
    await db.collection('print_jobs').doc(job.id).set({
      jobId: job.id,
      uid: job.uid,
      userEmail: job.userEmail,
      userName: job.userName,
      name: job.name,
      source: job.source,
      device: job.device,
      ip: job.ip,
      colorMode: job.colorMode,
      pagesPerCopy: job.pagesPerCopy,
      pagesPerSheet: job.pagesPerSheet,
      copies: job.copies,
      totalPages: job.totalPages,
      costBdt: job.costBdt,
      paper: job.paper,
      orientation: job.orientation,
      quality: job.quality,
      pageMode: job.pageMode,
      customPages: job.customPages || '',
      size: job.size,
      status: job.status,
      createdAt: job.createdAt,
      timestamp: admin.firestore.FieldValue.serverTimestamp()
    });
  } catch (err) {
    console.error('[Firestore] Save job failed:', err.message);
  }
}

async function updateJobStatusInFirestore(job, ok) {
  cacheUpsertJob({ id: job.id, status: job.status });
  if (ok) {
    const colorInc = typeof job.colorSheets === 'number' ? job.colorSheets : (job.colorMode === 'Color' ? job.totalPages : 0);
    const bwInc = typeof job.bwSheets === 'number' ? job.bwSheets : (job.colorMode === 'B&W' ? job.totalPages : 0);
    const costInc = typeof job.costBdt === 'number' ? job.costBdt : computeDueBdt(colorInc, bwInc);
    dbCache.summary.totalJobs = (dbCache.summary.totalJobs || 0) + 1;
    dbCache.summary.totalPages = (dbCache.summary.totalPages || 0) + job.totalPages;
    dbCache.summary.colorPages = (dbCache.summary.colorPages || 0) + colorInc;
    dbCache.summary.bwPages = (dbCache.summary.bwPages || 0) + bwInc;

    if (job.uid) {
      if (!memoryUserDues[job.uid]) memoryUserDues[job.uid] = { dueColorPages: 0, dueBwPages: 0 };
      if (job.colorMode === 'Color') memoryUserDues[job.uid].dueColorPages += job.totalPages;
      else memoryUserDues[job.uid].dueBwPages += job.totalPages;

      const u = dbCache.users[job.uid] || { uid: job.uid, email: job.userEmail, name: job.userName };
      u.totalJobs = (u.totalJobs || 0) + 1;
      u.totalPages = (u.totalPages || 0) + job.totalPages;
      u.colorPages = (u.colorPages || 0) + colorInc;
      u.bwPages = (u.bwPages || 0) + bwInc;
      u.dueColorPages = (u.dueColorPages || 0) + colorInc;
      u.dueBwPages = (u.dueBwPages || 0) + bwInc;
      u.dueAmountBdt = resolveUserDueBdt(u) + costInc;
      u.dueResetFlag = true;
      dbCache.users[job.uid] = u;
    }
  }

  if (!db) return;
  try {
    await db.collection('print_jobs').doc(job.id).update({
      status: job.status,
      completedAt: new Date().toISOString()
    });
    if (ok) {
      const inc = admin.firestore.FieldValue.increment;
      const colorInc = typeof job.colorSheets === 'number' ? job.colorSheets : (job.colorMode === 'Color' ? job.totalPages : 0);
      const bwInc = typeof job.bwSheets === 'number' ? job.bwSheets : (job.colorMode === 'B&W' ? job.totalPages : 0);
      const costInc = typeof job.costBdt === 'number' ? job.costBdt : computeDueBdt(colorInc, bwInc);

      await db.collection('stats').doc('summary').set({
        totalJobs: inc(1),
        totalPages: inc(job.totalPages),
        colorPages: inc(colorInc),
        bwPages: inc(bwInc),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });

      if (job.uid) {
        await db.collection('users').doc(job.uid).set({
          uid: job.uid,
          email: job.userEmail,
          name: job.userName,
          totalJobs: inc(1),
          totalPages: inc(job.totalPages),
          colorPages: inc(colorInc),
          bwPages: inc(bwInc),
          dueColorPages: inc(colorInc),
          dueBwPages: inc(bwInc),
          dueAmountBdt: inc(costInc),
          lastDevice: job.device,
          lastIp: job.ip,
          lastPrintAt: job.createdAt
        }, { merge: true });
      }
    }
  } catch (err) {
    console.error('[Firestore] Update status failed:', err.message);
  }
}

app.use(express.static(path.join(__dirname, 'public')));
app.use('/assets', express.static(path.join(__dirname, 'assets')));

app.get('/api/public-config', (req, res) => {
  res.json({
    firebaseConfig: webConfig,
    googleClientId: process.env.GOOGLE_CLIENT_ID || '',
    firestoreEnabled: Boolean(db),
    rates: getCurrentRatesObj()
  });
});

app.post('/api/me', requireGoogleUser, async (req, res) => {
  const devInfo = parseDeviceInfo(req);
  await ensureDbCacheLoaded();
  await upsertUserOnLogin(req.user, devInfo);
  const authorized = req.user.isAdmin || Boolean((dbCache.users[req.user.uid] || {}).authorized);
  const duplexAuthorized = req.user.isAdmin || Boolean((dbCache.users[req.user.uid] || {}).duplexAuthorized);
  res.json({ user: { ...req.user, authorized, duplexAuthorized } });
});





app.post('/api/admin/authorize-user', requireGoogleUser, express.json(), async (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: 'Only Admin can authorize users' });
  }
  const targetUid = req.body && req.body.uid;
  const authorized = Boolean(req.body && req.body.authorized);
  if (!targetUid) {
    return res.status(400).json({ error: 'Missing user uid' });
  }
  if (!dbCache.users[targetUid]) {
    dbCache.users[targetUid] = { uid: targetUid };
  }
  dbCache.users[targetUid].authorized = authorized;

  if (db) {
    try {
      await db.collection('users').doc(targetUid).set({
        authorized,
        authorizedBy: req.user.email,
        authorizedAt: new Date().toISOString()
      }, { merge: true });
    } catch (err) {
      return res.status(500).json({ error: `Failed to update user authorization: ${err.message}` });
    }
  }
  console.log(`[Admin] User ${targetUid} authorized=${authorized} by ${req.user.email}`);
  res.json({ ok: true, uid: targetUid, authorized });
});

app.post('/api/admin/authorize-duplex', requireGoogleUser, express.json(), async (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: 'Only Admin can manage double-sided access' });
  }
  const targetUid = req.body && req.body.uid;
  const duplexAuthorized = Boolean(req.body && req.body.duplexAuthorized);
  if (!targetUid) {
    return res.status(400).json({ error: 'Missing user uid' });
  }
  if (!dbCache.users[targetUid]) {
    dbCache.users[targetUid] = { uid: targetUid };
  }
  dbCache.users[targetUid].duplexAuthorized = duplexAuthorized;

  if (db) {
    try {
      await db.collection('users').doc(targetUid).set({
        duplexAuthorized,
        duplexAuthorizedBy: req.user.email,
        duplexAuthorizedAt: new Date().toISOString()
      }, { merge: true });
    } catch (err) {
      return res.status(500).json({ error: `Failed to update double-sided access: ${err.message}` });
    }
  }
  console.log(`[Admin] User ${targetUid} duplexAuthorized=${duplexAuthorized} by ${req.user.email}`);
  res.json({ ok: true, uid: targetUid, duplexAuthorized });
});

app.post('/api/admin/release-job/:id', requireGoogleUser, async (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: 'Only Admin can start Photo Glossy jobs' });
  }
  const jobId = req.params.id;
  const idx = jobs.findIndex(j => j.id === jobId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Job files are no longer in active memory (server may have restarted). Ask user to re-upload.' });
  }
  const [job] = jobs.splice(idx, 1);
  job.status = 'queued';
  job.progress = 0;
  jobs.push(job);
  cacheUpsertJob({ id: job.id, status: 'queued' });
  if (db) {
    db.collection('print_jobs').doc(job.id).update({ status: 'queued' }).catch(() => {});
  }
  console.log(`[Admin] Released Photo Glossy job ${job.id} into live queue by ${req.user.email}`);
  res.json({ ok: true });
});

app.post('/api/admin/queue-toggle', requireGoogleUser, express.json(), async (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: 'Only Admin can pause or resume the queue' });
  }
  const nextPaused = (req.body && typeof req.body.paused === 'boolean') ? req.body.paused : !queuePaused;
  queuePaused = nextPaused;
  if (db) {
    try {
      await db.collection('settings').doc('queue').set({
        paused: queuePaused,
        updatedBy: req.user.email,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch (err) {}
  }
  console.log(`[Admin] Queue ${queuePaused ? 'PAUSED' : 'RESUMED'} by ${req.user.email}`);
  res.json({ ok: true, queuePaused });
});

app.post('/api/admin/rates', requireGoogleUser, express.json(), async (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: 'Only Admin can change pricing rates' });
  }
  const b = Number(req.body && req.body.bwBdt);
  const bd = Number(req.body && req.body.bwDoubleBdt !== undefined ? req.body.bwDoubleBdt : rateBwDoubleBdt);
  const bdo = Number(req.body && req.body.bwDoubleOneSheetBdt !== undefined ? req.body.bwDoubleOneSheetBdt : rateBwDoubleOneSheetBdt);
  const t1 = Number(req.body && req.body.t1Bdt !== undefined ? req.body.t1Bdt : rateColorT1Bdt);
  const t2 = Number(req.body && req.body.t2Bdt !== undefined ? req.body.t2Bdt : rateColorT2Bdt);
  const t3 = Number(req.body && req.body.t3Bdt !== undefined ? req.body.t3Bdt : (req.body && req.body.colorBdt !== undefined ? req.body.colorBdt : rateColorT3Bdt));
  const t4 = Number(req.body && req.body.t4Bdt !== undefined ? req.body.t4Bdt : rateColorT4Bdt);
  if ([b, bd, bdo, t1, t2, t3, t4].some(v => !Number.isFinite(v) || v < 0 || v > 500)) {
    return res.status(400).json({ error: 'Invalid rates. Enter values between 0 and 500 BDT.' });
  }
  rateBwBdt = Math.round(b * 100) / 100;
  rateBwDoubleBdt = Math.round(bd * 100) / 100;
  rateBwDoubleOneSheetBdt = Math.round(bdo * 100) / 100;
  rateColorT1Bdt = Math.round(t1 * 100) / 100;
  rateColorT2Bdt = Math.round(t2 * 100) / 100;
  rateColorT3Bdt = Math.round(t3 * 100) / 100;
  rateColorT4Bdt = Math.round(t4 * 100) / 100;
  rateColorBdt = rateColorT3Bdt;
  dbCache.rates = getCurrentRatesObj();

  if (db) {
    try {
      await db.collection('settings').doc('pricing').set({
        ...getCurrentRatesObj(),
        updatedBy: req.user.email,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch (err) {
      return res.status(500).json({ error: `Failed to save rates in Firestore: ${err.message}` });
    }
  }
  console.log(`[Admin] Updated tiered rates: 0-5%=${rateColorT1Bdt}, 6-10%=${rateColorT2Bdt}, 10-15%=${rateColorT3Bdt}, >15%=${rateColorT4Bdt}, B&W=${rateBwBdt} by ${req.user.email}`);
  res.json({ ok: true, rates: getCurrentRatesObj() });
});

app.post('/api/admin/set-due', requireGoogleUser, express.json(), async (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: 'Only Admin can edit user dues' });
  }
  const targetUid = req.body && req.body.uid;
  const amount = Math.round(Number(req.body && req.body.dueAmountBdt));
  if (!targetUid || !Number.isFinite(amount) || amount < 0) {
    return res.status(400).json({ error: 'Valid uid and non-negative dueAmountBdt required' });
  }
  await ensureDbCacheLoaded();
  if (memoryUserDues[targetUid]) {
    memoryUserDues[targetUid] = { dueColorPages: 0, dueBwPages: 0 };
  }
  if (dbCache.users[targetUid]) {
    dbCache.users[targetUid].dueAmountBdt = amount;
    dbCache.users[targetUid].dueResetFlag = true;
    if (amount === 0) {
      dbCache.users[targetUid].dueColorPages = 0;
      dbCache.users[targetUid].dueBwPages = 0;
    }
  }
  if (db) {
    try {
      const updateObj = {
        dueAmountBdt: amount,
        dueResetFlag: true,
        lastAdjustedAt: new Date().toISOString(),
        lastAdjustedBy: req.user.email
      };
      if (amount === 0) {
        updateObj.dueColorPages = 0;
        updateObj.dueBwPages = 0;
      }
      await db.collection('users').doc(targetUid).set(updateObj, { merge: true });
    } catch (err) {
      return res.status(500).json({ error: `Failed to update due in Firestore: ${err.message}` });
    }
  }
  console.log(`[Admin] Set due for uid=${targetUid} to ${amount} BDT by ${req.user.email}`);
  res.json({ ok: true, dueAmountBdt: amount });
});

app.post('/api/admin/reset-due', requireGoogleUser, express.json(), async (req, res) => {
  if (!req.user.isAdmin) {
    return res.status(403).json({ error: 'Only Admin can reset user dues' });
  }
  const targetUid = req.body && req.body.uid;
  if (!targetUid) {
    return res.status(400).json({ error: 'Missing user uid' });
  }

  memoryUserDues[targetUid] = { dueColorPages: 0, dueBwPages: 0 };
  if (dbCache.users[targetUid]) {
    dbCache.users[targetUid].dueColorPages = 0;
    dbCache.users[targetUid].dueBwPages = 0;
    dbCache.users[targetUid].dueAmountBdt = 0;
    dbCache.users[targetUid].dueResetFlag = true;
  }

  if (db) {
    try {
      await db.collection('users').doc(targetUid).set({
        dueColorPages: 0,
        dueBwPages: 0,
        dueAmountBdt: 0,
        dueResetFlag: true,
        lastPaidAt: new Date().toISOString(),
        lastPaidBy: req.user.email
      }, { merge: true });
    } catch (err) {
      return res.status(500).json({ error: `Failed to reset due in Firestore: ${err.message}` });
    }
  }

  console.log(`[Admin] Reset due for uid=${targetUid} by ${req.user.email}`);
  res.json({ ok: true });
});

app.get('/api/ruet/departments', (req, res) => {
  res.json({ departments: RUET_DEPARTMENTS });
});

app.get('/api/ruet/teachers', async (req, res) => {
  const dept = String(req.query.dept || 'eee').trim();
  const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    const data = await getRuetTeachersForDept(dept, refresh);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message || 'Failed to load teachers' });
  }
});

app.post('/api/ruet/cover-pdf', requireGoogleUser, express.json(), async (req, res) => {
  const outPdf = path.join(JOBS_DIR, `ruet_cover_${crypto.randomBytes(6).toString('hex')}.pdf`);
  try {
    const ok = await generateRuetCoverPdf(req.body || {}, outPdf);
    if (!ok || !fs.existsSync(outPdf)) {
      return res.status(500).json({ error: 'Could not generate RUET cover page PDF' });
    }
    const buf = fs.readFileSync(outPdf);
    fs.unlink(outPdf, () => {});
    res.setHeader('Content-Type', 'application/pdf');
    return res.send(buf);
  } catch (err) {
    if (fs.existsSync(outPdf)) fs.unlink(outPdf, () => {});
    return res.status(500).json({ error: err.message || 'Cover generation error' });
  }
});

app.post('/api/merge-preview', requireGoogleUser, upload.array('file', 15), async (req, res) => {
  const files = req.files || [];
  if (!files.length) return res.status(400).json({ error: 'No files uploaded' });
  const paper = ['A4', 'A5', 'Letter'].includes(req.body && req.body.paper) ? req.body.paper : 'A4';
  const orientation = (req.body && req.body.orientation === 'landscape') ? 'landscape' : 'portrait';
  const staged = [];
  const cleanupAll = () => {
    for (const s of staged) {
      if (fs.existsSync(s.path)) fs.unlink(s.path, () => {});
    }
  };
  try {
    for (const f of files) {
      const orig = decodeFilename(f.originalname);
      const ext = path.extname(orig).toLowerCase() || '.pdf';
      const p = `${f.path}${ext}`;
      fs.renameSync(f.path, p);
      staged.push({ path: p, ext, originalName: orig });
    }
    const merged = await mergeUploadedFilesToPdf(staged, paper, orientation);
    const buf = fs.readFileSync(merged.mergedPath);
    if (merged.isTemp && fs.existsSync(merged.mergedPath)) fs.unlink(merged.mergedPath, () => {});
    for (const et of (merged.extraTemps || [])) {
      if (fs.existsSync(et)) fs.unlink(et, () => {});
    }
    cleanupAll();
    res.setHeader('Content-Type', 'application/pdf');
    return res.send(buf);
  } catch (err) {
    cleanupAll();
    return res.status(500).json({ error: err.message || 'Multi-file preview failed' });
  }
});

app.post('/api/preview-office', requireGoogleUser, upload.single('file'), async (req, res) => {
  const f = req.file;
  if (!f) return res.status(400).json({ error: 'No file uploaded' });

  const originalName = decodeFilename(f.originalname);
  const ext = path.extname(originalName).toLowerCase();
  const inputPath = `${f.path}${ext}`;
  try {
    fs.renameSync(f.path, inputPath);
  } catch (e) {
    if (fs.existsSync(f.path)) fs.unlink(f.path, () => {});
    return res.status(500).json({ error: 'Failed to stage preview file' });
  }

  let convertedPdf = null;
  const cleanup = () => {
    if (fs.existsSync(inputPath)) fs.unlink(inputPath, () => {});
    if (convertedPdf && fs.existsSync(convertedPdf)) fs.unlink(convertedPdf, () => {});
  };

  if (!OFFICE_EXTS.has(ext)) {
    cleanup();
    return res.status(400).json({ error: `Unsupported preview format: ${ext || 'unknown'}` });
  }

  try {
    convertedPdf = await convertOfficeToPdf(inputPath, JOBS_DIR);
    if (!convertedPdf || !fs.existsSync(convertedPdf)) {
      cleanup();
      return res.status(500).json({ error: 'Could not convert Office document for preview.' });
    }
    const pdfBuf = fs.readFileSync(convertedPdf);
    cleanup();
    res.setHeader('Content-Type', 'application/pdf');
    return res.send(pdfBuf);
  } catch (err) {
    cleanup();
    return res.status(500).json({ error: err.message || 'Preview conversion failed' });
  }
});

app.post('/api/print-file', requireGoogleUser, upload.fields([{ name: 'file', maxCount: 15 }, { name: 'backFile', maxCount: 1 }]), async (req, res) => {
  const uploadedFiles = (req.files && req.files.file) || (req.file ? [req.file] : []);
  const mainFile = uploadedFiles[0];
  const backUpload = req.files && req.files.backFile && req.files.backFile[0];
  if (!mainFile) {
    if (backUpload && fs.existsSync(backUpload.path)) fs.unlink(backUpload.path, () => {});
    return res.status(400).json({ error: 'No file uploaded' });
  }

  const stagedMainFiles = uploadedFiles.map(f => {
    const orig = decodeFilename(f.originalname);
    const e = path.extname(orig).toLowerCase() || '.pdf';
    const p = `${f.path}${e}`;
    fs.renameSync(f.path, p);
    return { path: p, ext: e, originalName: orig };
  });

  const originalName = stagedMainFiles.length > 1
    ? `${stagedMainFiles[0].originalName} (+${stagedMainFiles.length - 1} more)`
    : stagedMainFiles[0].originalName;
  let ext = stagedMainFiles[0].ext;
  let inputPath = stagedMainFiles[0].path;

  let backPath = null;
  if (backUpload) {
    const bExt = path.extname(decodeFilename(backUpload.originalname)).toLowerCase() || '.png';
    backPath = `${backUpload.path}${bExt}`;
    fs.renameSync(backUpload.path, backPath);
  }

  const extraCleanup = stagedMainFiles.slice(1).map(x => x.path);
  const cleanup = () => {
    if (fs.existsSync(inputPath)) fs.unlink(inputPath, () => {});
    if (backPath && fs.existsSync(backPath)) fs.unlink(backPath, () => {});
    for (const p of extraCleanup) {
      if (fs.existsSync(p)) fs.unlink(p, () => {});
    }
  };

  if (!fs.existsSync(PPD_PATH)) {
    cleanup();
    return res.status(500).json({ error: 'Epson PPD (/etc/cups/ppd/epson_l3210.ppd) not found in container' });
  }

  const jobId = crypto.randomBytes(6).toString('hex');
  const outPath = path.join(JOBS_DIR, `${jobId}.prn`);
  const paper = ['A4', 'A5', 'Letter'].includes(req.body.paper) ? req.body.paper : 'A4';
  const isGray = (req.body.color === 'Gray' || req.body.color === 'MONO');
  const ink = isGray ? 'MONO' : 'COLOR';
  const colorMode = isGray ? 'B&W' : 'Color';
  const copies = Math.max(1, Math.min(20, parseInt(req.body.copies || '1', 10) || 1));
  const pagesPerSheet = [1, 2, 4, 6, 9, 16].includes(parseInt(req.body.pagesPerSheet, 10))
    ? parseInt(req.body.pagesPerSheet, 10)
    : 1;
  const orientation = req.body.orientation === 'landscape' ? 'landscape' : 'portrait';
  const reqPrintSides = req.body.printSides === 'double' ? 'double' : 'single';
  const pageOrder = req.body.pageOrder === 'normal' ? 'normal' : 'reverse';
  const pageMode = req.body.pageMode || 'all';
  const customPages = String(req.body.customPages || '').replace(/[^0-9,\-]/g, '');
  const photocopy = req.body.photocopy === 'true' || req.body.photocopy === '1';
  const cropMargins = req.body.cropMargins === 'true' || req.body.cropMargins === '1';
  const scheduledFor = parseInt(req.body.scheduledFor || '0', 10) || 0;
  const scheduleLabel = String(req.body.scheduleLabel || '').slice(0, 24);
  let quality = ['PLAIN_NORMAL', 'PLAIN_HIGH'].includes(req.body.quality)
    ? req.body.quality
    : 'PLAIN_NORMAL';
  const layoutPreset = ['none', 'id_card', 'passport', 'passport_4', 'passport_8'].includes(req.body.layoutPreset)
    ? req.body.layoutPreset
    : 'none';
  const isPassportPreset = (layoutPreset === 'passport' || layoutPreset === 'passport_4' || layoutPreset === 'passport_8');
  const passportCopies = isPassportPreset
    ? Math.max(5, Math.min(60, parseInt(req.body.passportCopies || '5', 10) || 5))
    : 0;
  const passportMedia = (isPassportPreset && req.body.passportMedia === 'PMPHOTO_NORMAL')
    ? 'PMPHOTO_NORMAL'
    : 'PLAIN_NORMAL';
  if (isPassportPreset && passportMedia === 'PMPHOTO_NORMAL') {
    quality = 'PMPHOTO_NORMAL';
  }

  if (stagedMainFiles.length > 1) {
    try {
      const merged = await mergeUploadedFilesToPdf(stagedMainFiles, paper, orientation);
      extraCleanup.push(inputPath, ...(merged.extraTemps || []));
      if (merged.isTemp) extraCleanup.push(merged.mergedPath);
      inputPath = merged.mergedPath;
      ext = '.pdf';
    } catch (mErr) {
      cleanup();
      return res.status(500).json({ error: mErr.message || 'Could not merge uploaded files.' });
    }
  } else if (OFFICE_EXTS.has(ext)) {
    const convertedPdf = await convertOfficeToPdf(inputPath, JOBS_DIR);
    if (!convertedPdf) {
      cleanup();
      return res.status(500).json({ error: 'Could not convert Office document to PDF.' });
    }
    extraCleanup.push(inputPath);
    inputPath = convertedPdf;
    ext = '.pdf';
  }

  if (photocopy) {
    const cleanPath = path.join(JOBS_DIR, `${jobId}_scan${ext}`);
    const cleaned = await applyPhotocopyFilter(inputPath, ext, cleanPath);
    if (cleaned) {
      extraCleanup.push(inputPath);
      inputPath = cleaned;
    }
  }

  if (cropMargins && ext === '.pdf') {
    const croppedPdf = path.join(JOBS_DIR, `${jobId}_crop.pdf`);
    const cropped = await cropPdfMargins(inputPath, croppedPdf);
    if (cropped) {
      extraCleanup.push(inputPath);
      inputPath = cropped;
    }
  }

  if (req.body.coverMeta) {
    try {
      const cMeta = JSON.parse(req.body.coverMeta);
      if (cMeta && cMeta.enabled) {
        const coverPdf = path.join(JOBS_DIR, `${jobId}_cover.pdf`);
        const mergedPdf = path.join(JOBS_DIR, `${jobId}_with_cover.pdf`);
        extraCleanup.push(coverPdf, mergedPdf);
        const genOk = await generateRuetCoverPdf(cMeta, coverPdf);
        if (genOk) {
          const mergedOk = await prependCoverToDocument(coverPdf, inputPath, ext, mergedPdf);
          if (mergedOk) {
            extraCleanup.push(inputPath);
            inputPath = mergedOk;
            ext = '.pdf';
          }
        }
      }
    } catch (e) {
      console.warn('[CoverPage] Failed to attach cover:', e.message);
    }
  }

  let activePageMode = pageMode;
  let activeCustomPages = customPages;
  let activePagesPerSheet = pagesPerSheet;

  if (layoutPreset === 'none' && activePagesPerSheet === 1) {
    const normPdf = path.join(JOBS_DIR, `${jobId}_norm.pdf`);
    const normOk = await normalizeToPaperSheet({ inputPath, ext, paper, orientation, outPdfPath: normPdf });
    if (normOk) {
      extraCleanup.push(inputPath, normPdf);
      inputPath = normOk;
      ext = '.pdf';
    }
  }

  if (layoutPreset !== 'none') {
    const composedPdf = path.join(JOBS_DIR, `${jobId}_preset.pdf`);
    extraCleanup.push(composedPdf);
    const composedPath = await composePresetPdf({
      inputPath, ext, backPath, preset: layoutPreset, passportCopies, paper, orientation, outPdfPath: composedPdf
    });
    if (!composedPath) {
      cleanup();
      return res.status(500).json({ error: 'Failed to compose ID Card / Passport Photo sheet.' });
    }
    extraCleanup.push(inputPath);
    inputPath = composedPath;
    ext = path.extname(composedPath).toLowerCase() || '.pdf';
    activePageMode = 'all';
    activeCustomPages = '';
    activePagesPerSheet = 1;
  }

  const selectedPageList = await getSelectedPageList(inputPath, ext, activePageMode, activeCustomPages);
  const selectedPages = selectedPageList.length;
  if (selectedPages === 0) {
    cleanup();
    return res.status(400).json({ error: 'No pages matched your selected page filter.' });
  }
  const sheetsPerCopy = Math.ceil(selectedPages / activePagesPerSheet);
  const totalPages = sheetsPerCopy * copies;

  const canUseDuplex = req.user.isAdmin || Boolean((dbCache.users[req.user.uid] || {}).duplexAuthorized);
  if (reqPrintSides === 'double' && !canUseDuplex) {
    cleanup();
    return res.status(403).json({ error: 'Double-sided printing is restricted to approved accounts. Please ask Admin for access.' });
  }
  const isDoubleSided = (reqPrintSides === 'double' && layoutPreset !== 'id_card' && !isPassportPreset && sheetsPerCopy >= 2 && ext === '.pdf');
  const effectivePageOrder = isDoubleSided ? 'normal' : pageOrder;

  // Smart Color Detection: even if user selects Color, colorless sheets are billed & printed as B&W
  const sheetGroupsAll = [];
  for (let i = 0; i < selectedPageList.length; i += activePagesPerSheet) {
    sheetGroupsAll.push(selectedPageList.slice(i, i + activePagesPerSheet));
  }
  if (effectivePageOrder === 'reverse') sheetGroupsAll.reverse();

  let sheetColorPcts = sheetGroupsAll.map(() => 0);
  if (!isGray) {
    if (ext === '.pdf') {
      const maxP = Math.max(...selectedPageList, 1);
      const pagePctMap = await detectPdfPageColorPcts(inputPath, maxP);
      sheetColorPcts = sheetGroupsAll.map(grp => {
        const sumPct = grp.reduce((acc, p) => acc + (pagePctMap[p] || 0), 0);
        return Math.round((sumPct / Math.max(1, grp.length)) * 10) / 10;
      });
    } else {
      const imgPct = await detectImageColorPct(inputPath);
      sheetColorPcts = sheetGroupsAll.map(() => imgPct);
    }
  }
  const sheetIsColor = sheetColorPcts.map(pct => !isGray && pct > COLOR_GRACE_PCT);

  const colorSheetsPerCopy = sheetIsColor.filter(Boolean).length;
  const bwSheetsPerCopy = sheetIsColor.length - colorSheetsPerCopy;
  const colorSheets = colorSheetsPerCopy * copies;
  const bwSheets = bwSheetsPerCopy * copies;
  const isPhotoGlossyPassport = (isPassportPreset && passportMedia === 'PMPHOTO_NORMAL');
  const photoCountPerSheet = isPassportPreset ? passportCopies : 0;
  const effectiveColorMode = isPhotoGlossyPassport
    ? `Photo Glossy (${passportCopies}×)`
    : ((colorSheets > 0 && bwSheets > 0)
        ? `Mixed (${colorSheets}C+${bwSheets}B)`
        : (colorSheets > 0 ? 'Color' : 'B&W'));
  const effectiveInk = isPhotoGlossyPassport ? 'COLOR' : ((colorSheets === 0) ? 'MONO' : ink);
  const devInfo = parseDeviceInfo(req);
  const envVars = { PPD: PPD_PATH, PRINTER: 'epson_l3210', CUPS_SERVERROOT: '/etc/cups' };

  async function buildChunksForSheetIndices(indices, subJobId, subOutPath, subPageOrder) {
    const orderedIndices = subPageOrder === 'reverse' ? [...indices].reverse() : [...indices];
    const subSheetIsColor = orderedIndices.map(idx => sheetIsColor[idx]);
    const subColorSheets = subSheetIsColor.filter(Boolean).length;
    const subBwSheets = subSheetIsColor.length - subColorSheets;
    const subInk = (subColorSheets === 0) ? 'MONO' : ink;
    const subHasMixed = (ext === '.pdf' && subColorSheets > 0 && subBwSheets > 0 && orderedIndices.length > 1);

    const flatAllPages = [];
    for (const idx of orderedIndices) {
      for (const p of sheetGroupsAll[idx]) flatAllPages.push(p);
    }
    flatAllPages.sort((a, b) => a - b);

    const singleOpts = [
      '-o', `PageSize=${paper}`,
      '-o', `media=${paper}`,
      '-o', `Ink=${subInk}`,
      '-o', `MediaType=${quality}`,
      '-o', 'fit-to-page'
    ];
    if (orientation === 'landscape') singleOpts.push('-o', 'landscape');
    if (subPageOrder === 'reverse') singleOpts.push('-o', 'outputorder=reverse');
    if (activePagesPerSheet > 1) singleOpts.push('-o', `number-up=${activePagesPerSheet}`);
    if (isDoubleSided || activePageMode === 'custom') {
      singleOpts.push('-o', `page-ranges=${flatAllPages.join(',')}`);
    } else if (activePageMode === 'odd') {
      singleOpts.push('-o', 'page-set=odd');
    } else if (activePageMode === 'even') {
      singleOpts.push('-o', 'page-set=even');
    }

    const optsStr = `PageSize=${paper} media=${paper} Ink=${subInk} MediaType=${quality} fit-to-page`;
    const { finalBuf, diagLog } = await renderEscprBuffer({
      inputPath, ext, originalName, paper, cupsOpts: singleOpts, copies, optsStr, envVars
    });
    console.log('[CUPS Pipeline]', diagLog);
    if (!isValidEscpr(finalBuf)) {
      throw new Error(`Safety block (no paper wasted). Diagnostics: ${diagLog}`);
    }

    let chunks = [];
    let totalSize = finalBuf.length;
    const subTotalPages = orderedIndices.length * copies;
    if (subHasMixed || (ext === '.pdf' && finalBuf.length > PSRAM_CHUNK_THRESHOLD && orderedIndices.length > 1)) {
      const avgSheetBytes = Math.ceil(finalBuf.length / Math.max(1, subTotalPages));
      const maxSheetsPerChunk = Math.max(1, Math.floor(3800000 / Math.max(1, avgSheetBytes)));
      const chunkBatches = [];
      let curBatch = [];
      let curInk = null;
      for (let k = 0; k < orderedIndices.length; k++) {
        const sInk = subSheetIsColor[k] ? 'COLOR' : 'MONO';
        if (curBatch.length > 0 && ((subHasMixed && sInk !== curInk) || curBatch.length >= maxSheetsPerChunk)) {
          chunkBatches.push({ groups: curBatch, ink: curInk });
          curBatch = [];
        }
        curInk = sInk;
        curBatch.push(sheetGroupsAll[orderedIndices[k]]);
      }
      if (curBatch.length > 0) chunkBatches.push({ groups: curBatch, ink: curInk });

      totalSize = 0;
      let chunkSuccess = true;
      for (let c = 0; c < copies && chunkSuccess; c++) {
        for (let bIdx = 0; bIdx < chunkBatches.length; bIdx++) {
          const batchObj = chunkBatches[bIdx];
          const groupSlice = subPageOrder === 'reverse' ? [...batchObj.groups].reverse() : batchObj.groups;
          const flatPages = [];
          for (const g of groupSlice) {
            for (const p of g) flatPages.push(p);
          }
          flatPages.sort((a, b) => a - b);
          const rangeSpec = flatPages.join(',');
          const chunkInk = batchObj.ink || subInk;
          const chunkOpts = [
            '-o', `PageSize=${paper}`,
            '-o', `media=${paper}`,
            '-o', `Ink=${chunkInk}`,
            '-o', `MediaType=${quality}`,
            '-o', 'fit-to-page'
          ];
          if (orientation === 'landscape') chunkOpts.push('-o', 'landscape');
          if (subPageOrder === 'reverse') chunkOpts.push('-o', 'outputorder=reverse');
          if (activePagesPerSheet > 1) chunkOpts.push('-o', `number-up=${activePagesPerSheet}`);
          chunkOpts.push('-o', `page-ranges=${rangeSpec}`);
          const chunkOptsStr = `PageSize=${paper} media=${paper} Ink=${chunkInk} MediaType=${quality} fit-to-page`;
          const cRes = await renderEscprBuffer({
            inputPath, ext, originalName, paper, cupsOpts: chunkOpts, copies: 1, optsStr: chunkOptsStr, envVars
          });
          if (!isValidEscpr(cRes.finalBuf)) {
            chunkSuccess = false;
            break;
          }
          const cIdx = chunks.length;
          const cPath = path.join(JOBS_DIR, `${subJobId}_c${cIdx}.prn`);
          fs.writeFileSync(cPath, cRes.finalBuf);
          chunks.push({ index: cIdx, filePath: cPath, size: cRes.finalBuf.length });
          totalSize += cRes.finalBuf.length;
        }
      }
      if (!chunkSuccess || chunks.length === 0) {
        for (const ch of chunks) {
          if (fs.existsSync(ch.filePath)) fs.unlink(ch.filePath, () => {});
        }
        chunks = [];
        fs.writeFileSync(subOutPath, finalBuf);
        chunks.push({ index: 0, filePath: subOutPath, size: finalBuf.length });
        totalSize = finalBuf.length;
      } else {
        console.log(`[Chunker] Split large job ${subJobId} (${(finalBuf.length / 1048576).toFixed(2)} MB) into ${chunks.length} PSRAM-safe chunks`);
      }
    } else {
      fs.writeFileSync(subOutPath, finalBuf);
      chunks.push({ index: 0, filePath: subOutPath, size: finalBuf.length });
    }
    return { chunks, totalSize, colorSheets: subColorSheets * copies, bwSheets: subBwSheets * copies, totalPages: subTotalPages };
  }

  try {
    if (isDoubleSided) {
      const frontIndices = [];
      const backIndices = [];
      for (let i = 0; i < sheetGroupsAll.length; i++) {
        if (i % 2 === 0) frontIndices.push(i);
        else backIndices.push(i);
      }
      const totalDoubleSheets = backIndices.length * copies;
      const bwDoubleRate = (totalDoubleSheets === 1) ? rateBwDoubleOneSheetBdt : rateBwDoubleBdt;
      let pass1RawPerCopy = 0;
      let pass2RawPerCopy = 0;
      for (let i = 0; i < sheetGroupsAll.length; i += 2) {
        const hasBack = (i + 1) < sheetGroupsAll.length;
        if (!hasBack) {
          pass1RawPerCopy += sheetIsColor[i] ? getTierCostByColorPct(sheetColorPcts[i], false) : rateBwBdt;
        } else if (sheetIsColor[i] || sheetIsColor[i + 1]) {
          // Color double-sided physical sheet: always 1 BDT less than the sum of both sides' normal cost
          const cFront = sheetIsColor[i] ? getTierCostByColorPct(sheetColorPcts[i], false) : rateBwBdt;
          const cBack = sheetIsColor[i + 1] ? getTierCostByColorPct(sheetColorPcts[i + 1], false) : rateBwBdt;
          const sheetTotal = Math.max(0, cFront + cBack - 1);
          pass1RawPerCopy += cFront;
          pass2RawPerCopy += Math.max(0, sheetTotal - cFront);
        } else {
          // Pure B&W double-sided sheet
          pass1RawPerCopy += bwDoubleRate;
          pass2RawPerCopy += bwDoubleRate;
        }
      }
      const totalCostBdt = Math.round((pass1RawPerCopy + pass2RawPerCopy) * copies);
      const pass1CostBdt = Math.round(pass1RawPerCopy * copies);
      const pass2CostBdt = Math.max(0, totalCostBdt - pass1CostBdt);

      const backJobId = crypto.randomBytes(6).toString('hex');
      const backOutPath = path.join(JOBS_DIR, `${backJobId}.prn`);
      const pass1Res = await buildChunksForSheetIndices(frontIndices, jobId, outPath, 'normal');
      const pass2Res = await buildChunksForSheetIndices(backIndices, backJobId, backOutPath, 'normal');

      cleanup();

      const isAuthorized = req.user.isAdmin || Boolean((dbCache.users[req.user.uid] || {}).authorized);
      const pass1Status = !isAuthorized ? 'awaiting_admin' : ((scheduledFor > (Date.now() + 10000)) ? 'scheduled' : 'queued');
      const duplexOddTrailing = (sheetGroupsAll.length % 2 === 1);

      const pass1Job = {
        id: jobId,
        uid: req.user.uid,
        userEmail: req.user.email,
        userName: req.user.name,
        name: `${originalName} (Side 1/2)`,
        source: 'Web/Phone',
        device: devInfo.device,
        ip: devInfo.ip,
        colorMode: (pass1Res.colorSheets > 0 && pass1Res.bwSheets > 0) ? `Mixed (${pass1Res.colorSheets}C+${pass1Res.bwSheets}B)` : (pass1Res.colorSheets > 0 ? 'Color' : 'B&W (Duplex)'),
        colorSheets: pass1Res.colorSheets,
        bwSheets: pass1Res.bwSheets,
        pagesPerCopy: frontIndices.length,
        pagesPerSheet: activePagesPerSheet,
        copies,
        totalPages: pass1Res.totalPages,
        costBdt: pass1CostBdt,
        paper,
        orientation,
        quality,
        pageMode,
        customPages,
        printSides: 'double',
        duplexPass: 1,
        duplexBackJobId: backJobId,
        duplexTotalSheets: sheetGroupsAll.length,
        duplexOddTrailing,
        size: pass1Res.totalSize,
        chunks: pass1Res.chunks,
        currentChunk: 0,
        status: pass1Status,
        scheduledFor: (scheduledFor > (Date.now() + 10000)) ? scheduledFor : 0,
        scheduleLabel,
        createdAt: new Date().toISOString(),
        filePath: pass1Res.chunks[0].filePath
      };

      const pass2Job = {
        id: backJobId,
        uid: req.user.uid,
        userEmail: req.user.email,
        userName: req.user.name,
        name: `${originalName} (Side 2/2)`,
        source: 'Web/Phone',
        device: devInfo.device,
        ip: devInfo.ip,
        colorMode: (pass2Res.colorSheets > 0 && pass2Res.bwSheets > 0) ? `Mixed (${pass2Res.colorSheets}C+${pass2Res.bwSheets}B)` : (pass2Res.colorSheets > 0 ? 'Color' : 'B&W (Duplex)'),
        colorSheets: pass2Res.colorSheets,
        bwSheets: pass2Res.bwSheets,
        pagesPerCopy: backIndices.length,
        pagesPerSheet: activePagesPerSheet,
        copies,
        totalPages: pass2Res.totalPages,
        costBdt: pass2CostBdt,
        paper,
        orientation,
        quality,
        pageMode,
        customPages,
        printSides: 'double',
        duplexPass: 2,
        duplexFrontJobId: jobId,
        duplexTotalSheets: sheetGroupsAll.length,
        duplexOddTrailing,
        size: pass2Res.totalSize,
        chunks: pass2Res.chunks,
        currentChunk: 0,
        status: 'awaiting_duplex',
        scheduledFor: 0,
        scheduleLabel: '',
        createdAt: new Date().toISOString(),
        filePath: pass2Res.chunks[0].filePath
      };

      jobs.push(pass1Job);
      jobs.push(pass2Job);
      await saveJobToFirestore(pass1Job);
      await saveJobToFirestore(pass2Job);
      if (pass1Status === 'awaiting_admin') {
        sendAdminTelegram(pass1Job, 'Unauthorized User').catch(() => {});
        sendAdminBrevoEmail(pass1Job).catch(() => {});
      }
      console.log(`[Queue] Duplex Job ${jobId} (Side 1) + ${backJobId} (Side 2) by ${req.user.email} (${totalPages} sides, ${totalCostBdt} BDT)`);
      return res.json({
        ok: true,
        isDoubleSided: true,
        awaitingAdmin: pass1Status === 'awaiting_admin',
        awaitingReason: pass1Status === 'awaiting_admin' ? 'unauthorized' : null,
        job: { id: pass1Job.id, name: pass1Job.name, size: pass1Job.size, totalPages: pass1Job.totalPages, colorSheets: pass1Job.colorSheets, bwSheets: pass1Job.bwSheets, colorMode: pass1Job.colorMode, costBdt: totalCostBdt, status: pass1Job.status },
        backJob: { id: pass2Job.id, name: pass2Job.name, totalPages: pass2Job.totalPages, costBdt: pass2Job.costBdt, status: pass2Job.status, duplexOddTrailing }
      });
    }

    const rawSheetCostPerCopy = sheetColorPcts.reduce((sum, pct) => sum + getTierCostByColorPct(pct, isGray), 0);
    const costBdt = isPhotoGlossyPassport
      ? Math.round(photoCountPerSheet * copies * 6)
      : Math.round(rawSheetCostPerCopy * copies);

    const allIndices = sheetGroupsAll.map((_, idx) => idx);
    const singleRes = await buildChunksForSheetIndices(allIndices, jobId, outPath, pageOrder);
    cleanup();

    const job = {
      id: jobId,
      uid: req.user.uid,
      userEmail: req.user.email,
      userName: req.user.name,
      name: originalName,
      source: 'Web/Phone',
      device: devInfo.device,
      ip: devInfo.ip,
      colorMode: effectiveColorMode,
      colorSheets,
      bwSheets,
      pagesPerCopy: sheetsPerCopy,
      pagesPerSheet: activePagesPerSheet,
      copies,
      totalPages,
      costBdt,
      paper,
      orientation,
      quality,
      pageMode,
      customPages,
      printSides: 'single',
      size: singleRes.totalSize,
      chunks: singleRes.chunks,
      currentChunk: 0,
      status: (isPhotoGlossyPassport || !(req.user.isAdmin || Boolean((dbCache.users[req.user.uid] || {}).authorized))) ? 'awaiting_admin' : ((scheduledFor > (Date.now() + 10000)) ? 'scheduled' : 'queued'),
      scheduledFor: (scheduledFor > (Date.now() + 10000)) ? scheduledFor : 0,
      scheduleLabel,
      createdAt: new Date().toISOString(),
      filePath: singleRes.chunks[0].filePath
    };
    const needsAdminApproval = (job.status === 'awaiting_admin');
    jobs.push(job);
    await saveJobToFirestore(job);
    if (needsAdminApproval) {
      const reason = isPhotoGlossyPassport ? 'Photo Glossy' : 'Unauthorized User';
      sendAdminTelegram(job, reason).catch(() => {});
      sendAdminBrevoEmail(job).catch(() => {});
    }
    console.log(`[Queue] Job ${jobId} (${job.status}) by ${req.user.email} (${totalPages}p ${effectiveColorMode}, ${costBdt} BDT, ${singleRes.chunks.length} chunk(s))`);
    return res.json({ ok: true, awaitingAdmin: needsAdminApproval, awaitingReason: isPhotoGlossyPassport ? 'photo_glossy' : (needsAdminApproval ? 'unauthorized' : null), job: { id: job.id, name: job.name, size: job.size, totalPages, colorSheets, bwSheets, colorMode: effectiveColorMode, costBdt, status: job.status } });
  } catch (e) {
    cleanup();
    return res.status(500).json({ error: `Conversion exception: ${e.message}` });
  }
});

app.post('/api/print-raw', requireDeviceToken, express.raw({ type: '*/*', limit: '50mb' }), async (req, res) => {
  if (!req.body || req.body.length === 0) {
    return res.status(400).json({ error: 'Empty print payload' });
  }
  if (!isValidEscpr(req.body)) {
    return res.status(400).json({ error: `Rejected non-ESC/P-R payload: ${describeHeader(req.body)}` });
  }

  const jobId = crypto.randomBytes(6).toString('hex');
  const outPath = path.join(JOBS_DIR, `${jobId}.prn`);
  fs.writeFileSync(outPath, req.body);

  const devInfo = parseDeviceInfo(req);
  const job = {
    id: jobId,
    uid: 'admin_laptop_relay',
    userEmail: ADMIN_EMAIL,
    userName: 'Admin (Laptop Relay)',
    name: req.headers['x-job-name'] || `Laptop Job ${jobId}`,
    source: 'Laptop',
    device: devInfo.device,
    ip: devInfo.ip,
    colorMode: 'Color',
    pagesPerCopy: 1,
    pagesPerSheet: 1,
    copies: 1,
    totalPages: 1,
    costBdt: rateColorBdt,
    paper: 'A4',
    orientation: 'portrait',
    quality: 'Driver',
    pageMode: 'all',
    customPages: '',
    size: req.body.length,
    chunks: [{ index: 0, filePath: outPath, size: req.body.length }],
    currentChunk: 0,
    status: 'queued',
    createdAt: new Date().toISOString(),
    filePath: outPath
  };
  jobs.push(job);
  await saveJobToFirestore(job);
  res.json({ ok: true, jobId, size: job.size });
});

function cleanupJobFiles(job) {
  if (Array.isArray(job.chunks)) {
    for (const ch of job.chunks) {
      if (ch.filePath && fs.existsSync(ch.filePath)) fs.unlink(ch.filePath, () => {});
    }
  }
  if (job.filePath && fs.existsSync(job.filePath)) fs.unlink(job.filePath, () => {});
}

function parseEspJobToken(rawId) {
  const m = String(rawId || '').match(/^([a-f0-9]+?)(?:_c(\d+))?$/i);
  if (!m) return { baseId: String(rawId || ''), chunkIdx: null };
  return { baseId: m[1], chunkIdx: m[2] !== undefined ? parseInt(m[2], 10) : null };
}

function canRetryJobInMemory(job) {
  if (!job) return false;
  if (Array.isArray(job.chunks) && job.chunks.length > 0) {
    return job.chunks.every(ch => ch && ch.filePath && fs.existsSync(ch.filePath));
  }
  return Boolean(job.filePath && fs.existsSync(job.filePath));
}

// Clean up failed/cancelled job files only after 2 hours so users can click Retry on failed jobs
setInterval(() => {
  const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
  for (const j of jobs) {
    if ((j.status === 'failed' || j.status === 'cancelled') && !j.filesCleaned) {
      const ts = j.failedAt || (j.createdAt ? Date.parse(j.createdAt) : 0);
      if (ts && ts < twoHoursAgo) {
        cleanupJobFiles(j);
        j.filesCleaned = true;
      }
    }
  }
}, 300000);

// Auto-recover jobs stuck in 'printing' > 2 minutes without stream activity
function recoverStuckJobs() {
  const now = Date.now();
  for (const j of jobs) {
    if (j.status === 'printing' && j.printingAt && (now - j.printingAt > 120000)) {
      j.retries = (j.retries || 0) + 1;
      const curChunk = (Array.isArray(j.chunks) && j.chunks[j.currentChunk || 0]) || { filePath: j.filePath };
      if (j.retries <= 2 && curChunk.filePath && fs.existsSync(curChunk.filePath)) {
        j.status = 'queued';
        console.log(`[Queue] Re-queued stalled job ${j.id} chunk ${j.currentChunk || 0} (retry ${j.retries})`);
      } else {
        j.status = 'failed';
        j.failedAt = Date.now();
        j.billed = false;
        updateJobStatusInFirestore(j, false);
        sendTelegramFailAlert(j);
        console.log(`[Queue] Marked stalled job ${j.id} as failed (files kept for user retry)`);
      }
    }
  }
}

app.post('/api/jobs/:id/cancel', requireGoogleUser, async (req, res) => {
  const jobId = req.params.id;
  const memJob = jobs.find(j => j.id === jobId);
  if (memJob) {
    if (!req.user.isAdmin && memJob.uid !== req.user.uid) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    memJob.status = 'cancelled';
    cleanupJobFiles(memJob);
  }
  const cachedJob = dbCache.jobs.find(j => j.id === jobId);
  if (cachedJob) {
    if (!req.user.isAdmin && cachedJob.uid !== req.user.uid) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    cachedJob.status = 'cancelled';
  }
  if (db) {
    db.collection('print_jobs').doc(jobId).update({ status: 'cancelled' }).catch(() => {});
  }
  res.json({ ok: true });
});

app.post('/api/jobs/:id/retry', requireGoogleUser, async (req, res) => {
  const jobId = req.params.id;
  const idx = jobs.findIndex(j => j.id === jobId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Print file is no longer in server memory. Please re-upload the document to print again.' });
  }
  const memJob = jobs[idx];
  if (!req.user.isAdmin && memJob.uid !== req.user.uid) {
    return res.status(403).json({ error: 'Not allowed to retry this job' });
  }
  if (!canRetryJobInMemory(memJob)) {
    return res.status(410).json({ error: 'Print buffer expired. Please re-upload the document to print again.' });
  }
  const isAuthorized = req.user.isAdmin || Boolean((dbCache.users[memJob.uid] || {}).authorized);
  const isPhotoGlossy = String(memJob.colorMode || '').startsWith('Photo Glossy');
  const nextStatus = (isPhotoGlossy || !isAuthorized) ? 'awaiting_admin' : 'queued';

  // Move retried job to the end of active queue and reset state
  jobs.splice(idx, 1);
  memJob.status = nextStatus;
  memJob.currentChunk = 0;
  memJob.progress = 0;
  memJob.retries = 0;
  memJob.billed = false;
  memJob.printingAt = 0;
  memJob.failedAt = 0;
  jobs.push(memJob);

  cacheUpsertJob({ id: memJob.id, status: nextStatus });
  if (db) {
    db.collection('print_jobs').doc(memJob.id).update({
      status: nextStatus,
      retriedAt: new Date().toISOString()
    }).catch(() => {});
  }
  if (nextStatus === 'awaiting_admin') {
    sendAdminTelegram(memJob, 'Retry Request').catch(() => {});
  }
  console.log(`[Queue] Retried job ${memJob.id} (${memJob.name}) -> ${nextStatus} by ${req.user.email}`);
  res.json({ ok: true, status: nextStatus, job: { id: memJob.id, name: memJob.name, status: nextStatus } });
});

app.post('/api/jobs/:id/start-duplex-back', requireGoogleUser, async (req, res) => {
  const jobId = req.params.id;
  const idx = jobs.findIndex(j => j.id === jobId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Back-side print buffer expired. Please re-upload.' });
  }
  const memJob = jobs[idx];
  if (!req.user.isAdmin && memJob.uid !== req.user.uid) {
    return res.status(403).json({ error: 'Not allowed' });
  }
  if (memJob.status !== 'awaiting_duplex') {
    return res.status(400).json({ error: `Job is already ${memJob.status}` });
  }
  if (!canRetryJobInMemory(memJob)) {
    return res.status(410).json({ error: 'Back-side print buffer expired. Please re-upload.' });
  }
  const isAuthorized = req.user.isAdmin || Boolean((dbCache.users[memJob.uid] || {}).authorized);
  const nextStatus = isAuthorized ? 'queued' : 'awaiting_admin';
  jobs.splice(idx, 1);
  memJob.status = nextStatus;
  memJob.currentChunk = 0;
  memJob.progress = 0;
  jobs.push(memJob);
  cacheUpsertJob({ id: memJob.id, status: nextStatus });
  if (db) {
    db.collection('print_jobs').doc(memJob.id).update({ status: nextStatus }).catch(() => {});
  }
  if (nextStatus === 'awaiting_admin') {
    sendAdminTelegram(memJob, 'Duplex Side 2').catch(() => {});
  }
  console.log(`[Duplex] Started Side 2 job ${memJob.id} (${memJob.name}) -> ${nextStatus}`);
  res.json({ ok: true, status: nextStatus, job: { id: memJob.id, name: memJob.name, status: nextStatus } });
});

app.post('/api/jobs/:id/skip-duplex-back', requireGoogleUser, async (req, res) => {
  const jobId = req.params.id;
  const memJob = jobs.find(j => j.id === jobId);
  if (memJob) {
    if (!req.user.isAdmin && memJob.uid !== req.user.uid) {
      return res.status(403).json({ error: 'Not allowed' });
    }
    memJob.status = 'cancelled';
    cleanupJobFiles(memJob);
  }
  cacheUpsertJob({ id: jobId, status: 'cancelled' });
  if (db) {
    db.collection('print_jobs').doc(jobId).update({ status: 'cancelled' }).catch(() => {});
  }
  res.json({ ok: true });
});

app.get('/api/esp/poll', requireDeviceToken, (req, res) => {
  lastEspSeen = Date.now();
  if (req.query.status) {
    espPrinterStatus = String(req.query.status).slice(0, 40);
  }
  if (typeof req.query.ssid === 'string') {
    espWifiSsid = req.query.ssid.slice(0, 64);
  }
  if (req.query.hb === '1') {
    if (req.query.jobId && req.query.pct !== undefined) {
      const { baseId, chunkIdx } = parseEspJobToken(req.query.jobId);
      const activeJob = jobs.find(j => j.id === baseId && j.status === 'printing');
      if (activeJob) {
        const totalChunks = Array.isArray(activeJob.chunks) && activeJob.chunks.length > 0 ? activeJob.chunks.length : 1;
        const cIdx = chunkIdx !== null ? chunkIdx : (activeJob.currentChunk || 0);
        const rawPct = Math.min(99, Math.max(0, parseInt(req.query.pct, 10) || 0));
        const overallPct = Math.min(99, Math.round(((cIdx * 100) + rawPct) / totalChunks));
        activeJob.progress = overallPct;
        activeJob.printingAt = Date.now();
      }
    }
    return res.status(204).end();
  }
  recoverStuckJobs();
  if (queuePaused) return res.status(204).end();
  const nextJob = jobs.find(j => j.status === 'queued');
  if (!nextJob) return res.status(204).end();

  const totalChunks = Array.isArray(nextJob.chunks) && nextJob.chunks.length > 0 ? nextJob.chunks.length : 1;
  const cIdx = nextJob.currentChunk || 0;
  const curChunk = (Array.isArray(nextJob.chunks) && nextJob.chunks[cIdx]) || { filePath: nextJob.filePath, size: nextJob.size };

  nextJob.status = 'printing';
  if (cIdx === 0) nextJob.progress = 0;
  nextJob.printingAt = Date.now();
  cacheUpsertJob({ id: nextJob.id, status: 'printing' });
  if (db && cIdx === 0) {
    db.collection('print_jobs').doc(nextJob.id).update({ status: 'printing' }).catch(() => {});
  }

  const espJobId = totalChunks > 1 ? `${nextJob.id}_c${cIdx}` : nextJob.id;
  res.json({ id: espJobId, size: curChunk.size, name: nextJob.name });
});

app.get('/api/esp/job/:id', requireDeviceToken, (req, res) => {
  lastEspSeen = Date.now();
  const { baseId, chunkIdx } = parseEspJobToken(req.params.id);
  const job = jobs.find(j => j.id === baseId);
  if (!job) return res.status(404).end();
  const cIdx = chunkIdx !== null ? chunkIdx : (job.currentChunk || 0);
  const curChunk = (Array.isArray(job.chunks) && job.chunks[cIdx]) || { filePath: job.filePath, size: job.size };
  if (!curChunk.filePath || !fs.existsSync(curChunk.filePath)) return res.status(404).end();

  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', curChunk.size);
  const stream = fs.createReadStream(curChunk.filePath);
  stream.on('data', () => { lastEspSeen = Date.now(); job.printingAt = Date.now(); });
  stream.pipe(res);
});

app.post('/api/esp/job/:id/done', requireDeviceToken, express.json(), async (req, res) => {
  lastEspSeen = Date.now();
  const { baseId, chunkIdx } = parseEspJobToken(req.params.id);
  const job = jobs.find(j => j.id === baseId);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  const ok = !req.body || req.body.ok !== false;

  const totalChunks = Array.isArray(job.chunks) && job.chunks.length > 0 ? job.chunks.length : 1;
  const cIdx = chunkIdx !== null ? chunkIdx : (job.currentChunk || 0);

  if (ok && (cIdx + 1) < totalChunks) {
    job.currentChunk = cIdx + 1;
    job.status = 'queued';
    job.retries = 0;
    job.progress = Math.min(99, Math.round(((cIdx + 1) * 100) / totalChunks));
    job.printingAt = Date.now();
    console.log(`[Chunker] Job ${job.id} chunk ${cIdx + 1}/${totalChunks} done (${job.progress}%), queued next chunk`);
    return res.json({ ok: true, nextChunk: job.currentChunk });
  }

  if (ok) {
    if (job.billed) {
      return res.json({ ok: true, duplicate: true });
    }
    job.billed = true;
    job.status = 'completed';
    if ((job.colorSheets || 0) > 0) {
      lastColorPrintedAt = Date.now();
      keepaliveAlertSent = false;
    }
    job.progress = 100;
    cleanupJobFiles(job);
    job.filesCleaned = true;
    await updateJobStatusInFirestore(job, true);
  } else {
    job.billed = false;
    job.status = 'failed';
    job.failedAt = Date.now();
    await updateJobStatusInFirestore(job, false);
    sendTelegramFailAlert(job);
  }
  res.json({ ok: true });
});

function resolveUserDueBdt(u) {
  if (typeof u.dueAmountBdt === 'number') return u.dueAmountBdt;
  if (u.dueResetFlag) return computeDueBdt(u.dueColorPages || 0, u.dueBwPages || 0);
  return computeDueBdt(u.colorPages || 0, u.bwPages || 0);
}

function getRemainingJobPages(j) {
  const totalP = Math.max(1, Number(j.totalPages || 1));
  const isActive = j.status === 'printing' || (j.status === 'queued' && (j.currentChunk || 0) > 0);
  if (!isActive) return totalP;
  const pct = Math.min(99, Math.max(0, Number(j.progress || 0)));
  const donePages = Math.min(totalP - 1, Math.floor((pct * totalP) / 100));
  return Math.max(1, totalP - donePages);
}

function getJobQueueMeta(jobId, status) {
  const idx = jobs.findIndex(j => j.id === jobId);
  if (idx === -1) {
    return { status, progress: status === 'completed' ? 100 : 0, waitingPages: 0, canRetry: false };
  }
  const mem = jobs[idx];
  const isMidChunk = mem.status === 'queued' && (mem.currentChunk || 0) > 0;
  const uiStatus = isMidChunk ? 'printing' : mem.status;
  const totalP = Math.max(1, Number(mem.totalPages || 1));
  const pct = uiStatus === 'completed' ? 100 : Math.min(99, Math.max(0, Number(mem.progress || 0)));
  const currentPage = uiStatus === 'completed'
    ? totalP
    : Math.min(totalP, Math.floor((pct * totalP) / 100) + 1);

  let waitingPages = 0;
  if (uiStatus === 'queued') {
    for (let i = 0; i < idx; i++) {
      if (jobs[i].status === 'printing' || jobs[i].status === 'queued') {
        waitingPages += getRemainingJobPages(jobs[i]);
      }
    }
  }
  return {
    status: uiStatus,
    progress: pct,
    currentPage,
    waitingPages,
    canRetry: (uiStatus === 'failed') && canRetryJobInMemory(mem),
    duplexPass: mem.duplexPass || 0,
    duplexFrontJobId: mem.duplexFrontJobId || null,
    duplexBackJobId: mem.duplexBackJobId || null,
    duplexOddTrailing: Boolean(mem.duplexOddTrailing),
    duplexTotalSheets: mem.duplexTotalSheets || 0
  };
}

app.get('/api/status', requireGoogleUser, async (req, res) => {
  const espOnline = (Date.now() - lastEspSeen) < 15000;
  const isAdmin = req.user.isAdmin;

  await ensureDbCacheLoaded();

  let summary = { totalJobs: 0, totalPages: 0, colorPages: 0, bwPages: 0, dueAmountBdt: 0 };
  let recentJobs = [];
  let allUsers = [];

  if (dbCache.loaded || Object.keys(dbCache.users).length > 0 || dbCache.jobs.length > 0) {
    const activeIds = new Set(jobs.map(j => j.id));
    const tenMinAgo = Date.now() - 10 * 60 * 1000;

    if (isAdmin) {
      summary.totalJobs = dbCache.summary.totalJobs || 0;
      summary.totalPages = dbCache.summary.totalPages || 0;
      summary.colorPages = dbCache.summary.colorPages || 0;
      summary.bwPages = dbCache.summary.bwPages || 0;

      recentJobs = dbCache.jobs.slice(0, 30).map(d => {
        let st = d.status;
        if ((st === 'queued' || st === 'printing') && !activeIds.has(d.id)) {
          const ts = d.createdAt ? Date.parse(d.createdAt) : 0;
          if (ts && ts < tenMinAgo) {
            st = 'expired';
            d.status = 'expired';
            if (db) db.collection('print_jobs').doc(d.id).update({ status: 'expired' }).catch(() => {});
          }
        }
        return {
          id: d.id,
          name: d.name,
          userEmail: d.userEmail || '',
          device: d.device || d.source,
          colorMode: d.colorMode || 'Color',
          totalPages: d.totalPages || 1,
          costBdt: typeof d.costBdt === 'number'
            ? d.costBdt
            : computeDueBdt(d.colorMode === 'Color' ? (d.totalPages || 1) : 0, d.colorMode === 'B&W' ? (d.totalPages || 1) : 0),
          status: st,
          ...getJobQueueMeta(d.id, st),
          createdAt: d.createdAt
        };
      });

      let totalUnpaidBdt = 0;
      allUsers = Object.values(dbCache.users).map(u => {
        const dueBdt = resolveUserDueBdt(u);
        totalUnpaidBdt += dueBdt;
        return {
          uid: u.uid,
          email: u.email || '',
          name: u.name || '',
          role: u.role || 'user',
          authorized: (u.role === 'admin') || Boolean(u.authorized),
          duplexAuthorized: (u.role === 'admin') || Boolean(u.duplexAuthorized),
          totalJobs: u.totalJobs || 0,
          totalPages: u.totalPages || 0,
          colorPages: u.colorPages || 0,
          bwPages: u.bwPages || 0,
          dueAmountBdt: dueBdt,
          lastDevice: u.lastDevice || '—'
        };
      }).sort((a, b) => (b.dueAmountBdt - a.dueAmountBdt) || (b.totalPages - a.totalPages));
      summary.dueAmountBdt = totalUnpaidBdt;
    } else {
      const u = dbCache.users[req.user.uid];
      if (u) {
        summary = {
          totalJobs: u.totalJobs || 0,
          totalPages: u.totalPages || 0,
          colorPages: u.colorPages || 0,
          bwPages: u.bwPages || 0,
          dueAmountBdt: resolveUserDueBdt(u)
        };
      }
      recentJobs = dbCache.jobs
        .filter(d => d.uid === req.user.uid)
        .slice(0, 20)
        .map(d => ({
          id: d.id,
          name: d.name,
          colorMode: d.colorMode || 'Color',
          totalPages: d.totalPages || 1,
          costBdt: typeof d.costBdt === 'number'
            ? d.costBdt
            : computeDueBdt(d.colorMode === 'Color' ? (d.totalPages || 1) : 0, d.colorMode === 'B&W' ? (d.totalPages || 1) : 0),
          status: d.status,
          ...getJobQueueMeta(d.id, d.status),
          createdAt: d.createdAt
        }));
    }
  } else {
    const visible = isAdmin ? jobs : jobs.filter(j => j.uid === req.user.uid);
    recentJobs = visible.slice(-20).reverse().map(j => ({ ...j, ...getJobQueueMeta(j.id, j.status) }));
    for (const j of visible) {
      if (j.status === 'completed') {
        summary.totalJobs += 1;
        summary.totalPages += j.totalPages;
        if (j.colorMode === 'Color') summary.colorPages += j.totalPages;
        else summary.bwPages += j.totalPages;
      }
    }
    const memDue = memoryUserDues[req.user.uid] || { dueColorPages: 0, dueBwPages: 0 };
    summary.dueAmountBdt = computeDueBdt(memDue.dueColorPages, memDue.dueBwPages);
  }

  res.json({
    espOnline,
    queuePaused,
    espPrinterStatus: espOnline ? espPrinterStatus : 'Offline',
    espWifiSsid: (isAdmin && espOnline) ? espWifiSsid : undefined,
    user: { ...req.user, authorized: req.user.isAdmin || Boolean((dbCache.users[req.user.uid] || {}).authorized), duplexAuthorized: req.user.isAdmin || Boolean((dbCache.users[req.user.uid] || {}).duplexAuthorized) },
    rates: getCurrentRatesObj(),
    summary,
    jobs: recentJobs,
    allUsers: isAdmin ? allUsers : []
  });
});

app.listen(PORT, () => {
  console.log(`[Server] Cloud Print Relay listening on port ${PORT}`);
  ensureDbCacheLoaded();
  startTelegramPoller();
});

// Scheduled print release loop (every 15s)
setInterval(() => {
  const now = Date.now();
  for (const j of jobs) {
    if (j.status === 'scheduled' && j.scheduledFor && now >= j.scheduledFor) {
      j.status = 'queued';
      saveJobToFirestore(j).catch(() => {});
      console.log(`[Scheduler] Released scheduled job ${j.id} (${j.name})`);
    }
  }
}, 15000);

// Epson L3210 5-day Anti-Clog Keepalive check (every 1 hour)
setInterval(() => {
  const espOnline = (Date.now() - lastEspSeen) < 15000;
  const fiveDaysMs = 5 * 24 * 60 * 60 * 1000;
  if (espOnline && !keepaliveAlertSent && (Date.now() - lastColorPrintedAt) > fiveDaysMs) {
    keepaliveAlertSent = true;
    const botToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
    if (botToken && chatId) {
      telegramApi('sendMessage', {
        chat_id: chatId,
        text: '🧪 Epson L3210 Anti-Clog Reminder: No color print in 5+ days. Print a tiny CMYK keepalive strip?',
        reply_markup: {
          inline_keyboard: [[
            { text: '🖨️ Print Keepalive Strip', callback_data: 'keepalive:print' },
            { text: '⏭️ Snooze 5 Days', callback_data: 'keepalive:skip' }
          ]]
        }
      }).catch(() => {});
    }
  }
}, 3600000);

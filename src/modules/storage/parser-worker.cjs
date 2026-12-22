const { parentPort } = require('worker_threads');
const { PDFDocument } = require('pdf-lib');

if (!parentPort) {
  process.exit(1);
}

parentPort.on('message', async (message) => {
  const reply = (result) => parentPort.postMessage({ id: message?.id, result });
  try {
    const { buffer, mimeType, maxPdfPages = 10 } = message;
    const nodeBuf = Buffer.from(buffer);

    // Synthetic timeout test mode
    if (message._simulateHang) {
      // Spinloop or sleep to test termination
      await new Promise((r) => setTimeout(r, 60000));
      return;
    }

    if (mimeType === 'application/pdf') {
      try {
        const pdfDoc = await PDFDocument.load(nodeBuf, {
          ignoreEncryption: false,
          updateMetadata: false,
        });

        if (pdfDoc.isEncrypted) {
          reply({
            isValid: false,
            mimeType,
            fileSizeBytes: nodeBuf.length,
            error: 'Encrypted or password-protected PDF files are not supported.',
          });
          return;
        }

        const pageCount = pdfDoc.getPageCount();
        if (pageCount < 1) {
          reply({
            isValid: false,
            mimeType,
            fileSizeBytes: nodeBuf.length,
            error: 'PDF contains no pages.',
          });
          return;
        }

        if (pageCount > maxPdfPages) {
          reply({
            isValid: false,
            mimeType,
            fileSizeBytes: nodeBuf.length,
            pageCount,
            error: `PDF exceeds maximum allowable page count of ${maxPdfPages} pages (found ${pageCount}).`,
          });
          return;
        }

        reply({
          isValid: true,
          mimeType,
          fileSizeBytes: nodeBuf.length,
          pageCount,
        });
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid PDF structure';
        if (msg.toLowerCase().includes('encrypted') || msg.toLowerCase().includes('password')) {
          reply({
            isValid: false,
            mimeType,
            fileSizeBytes: nodeBuf.length,
            error: 'Encrypted or password-protected PDF files are not supported.',
          });
          return;
        }
        reply({
          isValid: false,
          mimeType,
          fileSizeBytes: nodeBuf.length,
          error: `Malformed PDF document: ${msg}`,
        });
        return;
      }
    }

    reply({
      isValid: false,
      mimeType,
      fileSizeBytes: nodeBuf.length,
      error: `Unsupported MIME type: ${mimeType}`,
    });
  } catch (outerErr) {
    reply({
      isValid: false,
      mimeType: message?.mimeType || 'unknown',
      fileSizeBytes: 0,
      error: `Worker execution error: ${outerErr instanceof Error ? outerErr.message : String(outerErr)}`,
    });
  }
});

// Loaded and listening: the main thread starts the parse time limit from here.
parentPort.postMessage({ ready: true });

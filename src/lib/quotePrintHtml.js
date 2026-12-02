// Builds the standalone HTML page that Quotes opens in a new tab to print or save as PDF.
// Pure: every value that reaches the markup is escaped, including the quote number.

export const formatMoney = (val) => {
  const num = parseFloat(val);
  if (isNaN(num)) return "$0.00";
  return "$" + num.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
};

export const escapeHtml = (str) => {
  if (!str) return "";
  return String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
};

export const buildQuotePrintHtml = ({ quoteData, items, discounts, subtotal, total, logoSrc }) => {
    const rowsHtml = items.map((item, i) => `
      <tr style="background: ${i % 2 === 0 ? '#f5f9f5' : '#ffffff'}; border-bottom: 1px solid #e0e0e0;">
        <td style="padding: 10px 12px; font-size: 12px;">${escapeHtml(item.description)}</td>
        <td style="padding: 10px 12px; font-size: 12px; text-align: center;">${item.qty}</td>
        <td style="padding: 10px 12px; font-size: 12px; text-align: center;">${formatMoney(item.unitPrice)}</td>
        <td style="padding: 10px 12px; font-size: 12px; text-align: right; font-weight: 700;">${formatMoney(item.qty * item.unitPrice)}</td>
      </tr>
    `).join('');

    const notesHtml = quoteData.notes ? `
      <div style="background: #E8F5E9; border-radius: 6px; padding: 14px 18px; margin-bottom: 24px;">
        <div style="font-size: 10px; font-weight: 700; color: #1B5E20; letter-spacing: 2px; margin-bottom: 6px;">NOTES</div>
        <div style="font-size: 11px; color: #333; line-height: 1.6; white-space: pre-wrap;">${escapeHtml(quoteData.notes)}</div>
      </div>
    ` : '';

    const addressHtml = quoteData.customerAddress ? `<div style="font-size: 12px; color: #666; margin-top: 2px;">${escapeHtml(quoteData.customerAddress)}</div>` : '';

  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Quote - ${escapeHtml(quoteData.quoteNumber)}</title>
<style>
  @media print { body { margin: 0; } @page { margin: 0.5in; size: letter; } }
  body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #333; margin: 0; padding: 0; }
</style></head><body>
<div style="width: 8.5in; min-height: 11in; padding: 0.6in; box-sizing: border-box;">
  <div style="height: 6px; background: #1B5E20; margin-bottom: 20px; border-radius: 3px;"></div>
  <div style="display: flex; justify-content: space-between; margin-bottom: 24px;">
    <div style="display: flex; align-items: flex-start; gap: 16px;">
      <img src="${logoSrc}" alt="Logo" style="width: 80px; height: 80px; object-fit: contain;" />
      <div>
        <div style="font-size: 22px; font-weight: 800; color: #1B5E20; letter-spacing: 1px; line-height: 1.2;">AARON'S LAWN CARE</div>
        <div style="font-size: 11px; color: #666; margin-top: 6px; line-height: 1.6;">502-926-8524<br/>gnaua429@gmail.com<br/>www.aaronslawncare502.com</div>
        <div style="font-size: 10px; color: #2E7D32; font-weight: 700; margin-top: 4px;">Fully Insured · Free Estimates</div>
      </div>
    </div>
    <div style="text-align: right;">
      <div style="font-size: 36px; font-weight: 800; color: #1B5E20; letter-spacing: 2px;">QUOTE</div>
      <div style="font-size: 12px; color: #666; margin-top: 4px;">${escapeHtml(quoteData.quoteNumber)}</div>
      <div style="font-size: 12px; color: #666; margin-top: 2px;">${quoteData.dateFormatted}</div>
    </div>
  </div>
  <div style="height: 2px; background: #4CAF50; margin-bottom: 20px; opacity: 0.6;"></div>
  <div style="margin-bottom: 24px;">
    <div style="font-size: 11px; font-weight: 700; color: #1B5E20; letter-spacing: 2px; margin-bottom: 6px;">PREPARED FOR</div>
    <div style="font-size: 15px; color: #333; font-weight: 600;">${escapeHtml(quoteData.customerName) || 'Customer'}</div>
    ${addressHtml}
  </div>
  <table style="width: 100%; border-collapse: collapse; margin-bottom: 24px;">
    <thead><tr style="background: #1B5E20; color: #fff;">
      <th style="padding: 10px 12px; text-align: left; font-size: 11px; font-weight: 700; letter-spacing: 1px;">DESCRIPTION</th>
      <th style="padding: 10px 12px; text-align: center; font-size: 11px; font-weight: 700; letter-spacing: 1px; width: 60px;">QTY</th>
      <th style="padding: 10px 12px; text-align: center; font-size: 11px; font-weight: 700; letter-spacing: 1px; width: 100px;">UNIT PRICE</th>
      <th style="padding: 10px 12px; text-align: right; font-size: 11px; font-weight: 700; letter-spacing: 1px; width: 100px;">AMOUNT</th>
    </tr></thead>
    <tbody>${rowsHtml}</tbody>
  </table>
  <div style="display: flex; justify-content: flex-end; margin-bottom: 30px;">
    <div style="width: 280px;">
      <div style="height: 2px; background: #1B5E20; margin-bottom: 12px;"></div>
      ${discounts.length > 0 ? `
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
          <span style="font-size: 14px; font-weight: 700; color: #333;">SUBTOTAL</span>
          <span style="font-size: 14px; font-weight: 700; color: #333;">${formatMoney(subtotal)}</span>
        </div>
        ${discounts.map(d => `
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
            <span style="font-size: 12px; color: #c62828;">${escapeHtml(d.description)}</span>
            <span style="font-size: 12px; font-weight: 700; color: #c62828;">-${formatMoney(d.amount)}</span>
          </div>
        `).join('')}
        <div style="height: 1px; background: #ccc; margin: 8px 0;"></div>
      ` : ''}
      <div style="display: flex; justify-content: space-between; align-items: center;">
        <span style="font-size: 18px; font-weight: 800; color: #1B5E20;">TOTAL</span>
        <span style="font-size: 18px; font-weight: 800; color: #1B5E20;">${formatMoney(total)}</span>
      </div>
    </div>
  </div>
  ${notesHtml}
  <div style="text-align: center; margin-top: 20px; font-size: 13px; color: #2E7D32; font-weight: 600; font-style: italic;">Thank you for choosing Aaron's Lawn Care!</div>
  <div style="height: 6px; background: #1B5E20; margin-top: 20px; border-radius: 3px;"></div>
</div>
<script>window.onload = function() { window.print(); }</script>
</body></html>`;
};

// Deterministic product rows: page N lists products (N-1)*50+1 … N*50.
const page = Number(document.body.dataset.page);
const tbody = document.querySelector('#products tbody');
for (let i = (page - 1) * 50 + 1; i <= page * 50; i++) {
  const tr = document.createElement('tr');
  tr.className = 'product';
  tr.dataset.sku = 'SKU-' + String(i).padStart(4, '0');
  tr.innerHTML =
    `<td class="title"><a href="/product/${i}">Product ${i}</a></td>` +
    `<td class="price">$${(5 + i * 1.25).toFixed(2)}</td>` +
    `<td class="stock">${i % 7 === 0 ? 'Out of stock' : 'In stock'}</td>`;
  tbody.append(tr);
}

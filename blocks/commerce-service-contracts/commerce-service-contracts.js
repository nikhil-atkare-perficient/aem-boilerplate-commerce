import { events } from '@dropins/tools/event-bus.js';
import {
  checkIsAuthenticated,
  CS_FETCH_GRAPHQL,
  CUSTOMER_LOGIN_PATH,
  CUSTOMER_ORDER_DETAILS_PATH,
  rootLink,
} from '../../scripts/commerce.js';
import {
  addContractLine,
  discardContractCart,
  getContracts,
  orderContract,
  removeContractLine,
  resumeContractCheckout,
  selectContractAddress,
  syncContracts,
  updateContractLine,
} from '../../scripts/service-contracts.js';
import { addressLines, addressSummary } from '../../scripts/service-contracts-provider.js';

const PRODUCTS_QUERY = `query SERVICE_CONTRACT_PRODUCTS($skus: [String]) {
  products(skus: $skus) {
    __typename
    sku
    name
    inStock
    ... on SimpleProductView {
      price { final { amount { value currency } } }
    }
    ... on ComplexProductView {
      priceRange { minimum { final { amount { value currency } } } }
    }
  }
}`;

/**
 * Looks products up in the catalog by part number (SKU).
 * @param {string[]} skus
 * @returns {Promise<Object>} products keyed by lower-case SKU
 */
async function lookupProducts(skus) {
  if (!skus.length) return {};
  try {
    const { data } = await CS_FETCH_GRAPHQL.fetchGraphQl(PRODUCTS_QUERY, {
      method: 'POST',
      variables: { skus },
    });
    return Object.fromEntries((data?.products || []).filter(Boolean).map((p) => {
      const amount = p.price?.final?.amount || p.priceRange?.minimum?.final?.amount || null;
      return [p.sku.toLowerCase(), {
        sku: p.sku,
        name: p.name,
        inStock: p.inStock,
        simple: p.__typename === 'SimpleProductView',
        amount,
      }];
    }));
  } catch (e) {
    console.error('Service contracts: product lookup failed', e);
    return {};
  }
}

const money = (value, currency) => {
  if (value === null || value === undefined || !currency) return '';
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value);
};

/** Small DOM helper: el('button.button.primary', { type: 'submit' }, 'Text', child) */
function el(spec, attributes = {}, ...children) {
  const [tag, ...classes] = spec.split('.');
  const node = document.createElement(tag || 'div');
  if (classes.length) node.className = classes.join(' ');
  Object.entries(attributes).forEach(([key, value]) => {
    if (value === false || value === null || value === undefined) return;
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, '');
    else node.setAttribute(key, value);
  });
  children.flat().forEach((child) => {
    if (child === null || child === undefined || child === false) return;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  });
  return node;
}

export default async function decorate(block) {
  if (!checkIsAuthenticated()) {
    window.location.href = rootLink(CUSTOMER_LOGIN_PATH);
    return;
  }

  const B = 'commerce-service-contracts';
  let busy = false;
  // Why the contracts could not be fetched from the provider, or '' when they were.
  let loadError = '';
  // Messages shown after the next render: { [contractId|'page']: { text, error } }
  const messages = {};

  const say = (key, text, error = false) => { messages[key] = { text, error }; };

  const header = () => el(
    `div.${B}__header`,
    {},
    el('h2', {}, 'Service Contracts'),
    el('p', {}, 'Add products to a contract, select one of its company addresses and order it on its own. Your shopping cart is not changed.'),
  );

  /** Fetches the customer's contracts and their addresses from the contract provider. */
  async function fetchContracts() {
    try {
      await syncContracts();
      loadError = '';
    } catch (e) {
      loadError = e.message || 'Your contracts could not be loaded.';
    }
  }

  async function render() {
    const contracts = await getContracts();
    const skus = [...new Set(contracts.flatMap((c) => c.lines.map((l) => l.sku)))];
    const products = await lookupProducts(skus);

    const messageOf = (key) => {
      const message = messages[key];
      delete messages[key];
      return el(`p.${B}__message${message?.error ? `.${B}__message--error` : ''}`, { role: 'status' }, message?.text || '');
    };

    /** Runs one action, then draws the block again. */
    const run = (key, action) => async (event) => {
      event?.preventDefault();
      if (busy) return;
      busy = true;
      block.classList.add(`${B}--busy`);
      try {
        await action(event);
      } catch (e) {
        say(key, e.message || 'Something went wrong.', true);
      } finally {
        busy = false;
        block.classList.remove(`${B}--busy`);
      }
      await render();
    };

    const contractCard = (contract) => {
      const { id } = contract;
      let currency = '';
      let subtotal = 0;
      let priced = true;

      const rows = contract.lines.map((line) => {
        const product = products[line.sku.toLowerCase()];
        const amount = product?.amount;
        if (amount) {
          currency = amount.currency;
          subtotal += amount.value * line.quantity;
        } else {
          priced = false;
        }
        return el(
          'tr',
          {},
          el('td', { 'data-label': 'Part number' }, line.sku),
          el(
            'td',
            { 'data-label': 'Product' },
            product?.name || line.name || '',
            product ? null : el(`span.${B}__note`, {}, ' Not found in the catalog'),
            product && !product.inStock ? el(`span.${B}__note`, {}, ' Out of stock') : null,
          ),
          el('td', { 'data-label': 'Unit price' }, amount ? money(amount.value, amount.currency) : ''),
          el(
            'td',
            { 'data-label': 'Quantity' },
            el('input', {
              type: 'number',
              min: '1',
              step: '1',
              value: String(line.quantity),
              'aria-label': `Quantity of ${line.sku}`,
              onchange: (event) => run(
                id,
                () => updateContractLine(id, line.sku, event.target.value),
              )(event),
            }),
          ),
          el('td', { 'data-label': 'Total' }, amount ? money(amount.value * line.quantity, amount.currency) : ''),
          el(
            'td',
            {},
            el('button.button.secondary', {
              type: 'button',
              'aria-label': `Remove ${line.sku}`,
              onclick: run(id, () => removeContractLine(id, line.sku)),
            }, 'Remove'),
          ),
        );
      });

      const addLine = run(id, async (event) => {
        const form = event.target;
        const sku = form.elements.sku.value.trim();
        const quantity = form.elements.quantity.value;
        if (!sku) throw new Error('Enter a part number.');
        const found = (await lookupProducts([sku]))[sku.toLowerCase()];
        if (!found) throw new Error(`Part number "${sku}" was not found.`);
        if (!found.simple) throw new Error(`"${found.sku}" has options to choose and can't be added by part number.`);
        await addContractLine(id, { sku: found.sku, quantity, name: found.name });
        say(id, `${found.sku} was added.`);
      });

      const addresses = contract.addresses || [];
      const picked = addresses.find((a) => a.id === contract.addressId) || null;

      const pickAddress = (event) => run(id, async () => {
        const hadCheckout = !!contract.cartId;
        await selectContractAddress(id, event.target.value);
        if (hadCheckout) say(id, 'The unfinished checkout was discarded because the address changed.');
      })(event);

      const order = run(id, async () => {
        const path = await orderContract(id);
        window.location.href = rootLink(path);
        await new Promise(() => {}); // leaving the page
      });

      const resume = run(id, async () => {
        const path = resumeContractCheckout(id);
        if (!path) throw new Error('This contract has no open checkout.');
        window.location.href = rootLink(path);
        await new Promise(() => {}); // leaving the page
      });

      const discard = run(id, async () => {
        await discardContractCart(id);
        say(id, 'The unfinished checkout was discarded.');
      });

      const orders = (contract.orders || []).filter((o) => o.number);
      const ordersList = orders.length
        ? el(
          `p.${B}__orders`,
          {},
          'Orders: ',
          ...orders.flatMap((o, i) => [
            i ? ', ' : null,
            el('a', { href: rootLink(`${CUSTOMER_ORDER_DETAILS_PATH}?orderRef=${encodeURIComponent(o.number)}`) }, `#${o.number}`),
            ` (${new Date(o.placedAt).toLocaleDateString()})`,
          ]),
        )
        : null;

      const cardHeader = el(
        `div.${B}__contract-header`,
        {},
        el('h3', {}, contract.name),
        el(`span.${B}__number`, {}, `Contract ${id}`),
      );

      const openCheckout = el(
        `div.${B}__actions`,
        {},
        el(`span.${B}__note`, {}, contract.listed
          ? 'A checkout for this contract is open. Changing the products or the address discards it.'
          : 'A checkout for this contract is open.'),
        el('button.button.primary', { type: 'button', onclick: resume }, 'Continue checkout'),
        el('button.button.secondary', { type: 'button', onclick: discard }, 'Discard checkout'),
      );

      // The provider no longer lists this contract: only its open checkout is left to deal with.
      if (!contract.listed) {
        return el(
          `section.${B}__contract`,
          { 'data-contract-id': id },
          cardHeader,
          messageOf(id),
          el(`p.${B}__empty`, {}, 'This contract is no longer in your list of contracts.'),
          el(`div.${B}__footer`, {}, el('span', {}), openCheckout),
          ordersList,
        );
      }

      let orderHint = '';
      if (!contract.lines.length) orderHint = 'Add a product to order this contract.';
      else if (!addresses.length) orderHint = 'This contract has no company address, so it can\'t be ordered.';
      else if (!picked) orderHint = 'Select a company address to order this contract.';

      return el(
        `section.${B}__contract`,
        { 'data-contract-id': id },
        cardHeader,
        messageOf(id),
        contract.lines.length
          ? el(
            `table.${B}__lines`,
            {},
            el('thead', {}, el(
              'tr',
              {},
              ...['Part number', 'Product', 'Unit price', 'Quantity', 'Total', ''].map((h) => el('th', { scope: 'col' }, h)),
            )),
            el('tbody', {}, rows),
          )
          : el(`p.${B}__empty`, {}, 'This contract has no products yet.'),
        el(
          `form.${B}__add`,
          { onsubmit: addLine },
          el('label', {}, 'Part number', el('input', {
            name: 'sku', type: 'text', required: true, autocomplete: 'off', placeholder: 'e.g. 5181-1211',
          })),
          el('label', {}, 'Quantity', el('input', {
            name: 'quantity', type: 'number', min: '1', step: '1', value: '1', required: true,
          })),
          el('button.button.primary', { type: 'submit' }, 'Add'),
        ),
        el(
          `div.${B}__address`,
          {},
          el('label', {}, 'Company address', el(
            'select',
            { name: 'address', disabled: addresses.length === 0, onchange: pickAddress },
            el('option', { value: '' }, 'Select company address'),
            addresses.map((a) => el('option', { value: a.id, selected: a.id === contract.addressId }, addressSummary(a))),
          )),
          picked
            ? el(`address.${B}__address-card`, {}, addressLines(picked).map((line) => el('span', {}, line)))
            : null,
          picked
            ? el(`p.${B}__note`, {}, contract.billingAddress
              ? `Billing address: ${addressSummary(contract.billingAddress)}`
              : 'Billing address: same as the company address.')
            : null,
        ),
        el(
          `div.${B}__footer`,
          {},
          el(
            `p.${B}__subtotal`,
            {},
            contract.lines.length && priced ? `Estimated subtotal: ${money(subtotal, currency)}` : '',
            contract.lines.length && priced ? el(`span.${B}__note`, {}, ' Tax, shipping and discounts are added at checkout.') : null,
          ),
          contract.cartId
            ? openCheckout
            : el(
              `div.${B}__actions`,
              {},
              orderHint ? el(`span.${B}__note`, {}, orderHint) : null,
              el('button.button.primary', {
                type: 'button',
                disabled: !!orderHint,
                onclick: order,
              }, 'Order contract'),
            ),
        ),
        ordersList,
      );
    };

    let emptyText = '';
    if (!contracts.length && !loadError) emptyText = 'There are no service contracts on your account.';

    block.replaceChildren(...[
      header(),
      loadError
        ? el(
          `div.${B}__notice`,
          { role: 'alert' },
          el('p', {}, loadError, contracts.length ? ' The contracts below are the ones loaded last time.' : ''),
          el('button.button.secondary', { type: 'button', onclick: run('page', fetchContracts) }, 'Try again'),
        )
        : null,
      messageOf('page'),
      contracts.length ? el(`div.${B}__list`, {}, contracts.map(contractCard)) : null,
      emptyText ? el(`p.${B}__empty`, {}, emptyText) : null,
    ].filter(Boolean));
  }

  block.replaceChildren(header(), el(`p.${B}__empty`, { role: 'status' }, 'Loading your contracts...'));
  await fetchContracts();
  await render();

  // The contracts changed (another tab, or a fetch in the background): draw again,
  // unless something is being typed or picked here.
  events.on('service-contracts/changed', () => {
    const active = document.activeElement;
    const editing = block.contains(active) && ['INPUT', 'SELECT'].includes(active.tagName);
    if (!busy && !editing) render().catch(console.error);
  });
}

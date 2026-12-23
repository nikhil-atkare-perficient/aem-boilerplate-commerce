/**
 * Service Contracts (POC 02, "custom cart" option).
 *
 * The customer's contracts, and the company addresses of each contract, come from a
 * third-party system (see service-contracts-provider.js). They are fetched when the
 * customer signs in and every time the contracts page opens. The customer adds part
 * numbers and quantities to a contract and picks one of its addresses. "Order contract"
 * builds a second cart for the logged-in customer (addProductsToNewCart), puts the
 * picked address on it and opens the existing /checkout page on it:
 * /checkout?contract=<contract number>. The address is not editable there.
 *
 * Commerce treats the newest cart as "the customer's cart" (customerCart). So that the
 * regular cart and a contract cart never get mixed up, every page is PINNED to one cart:
 *
 *  1. Requests that ask for customerCart are rewritten to read the pinned cart by its ID.
 *     - contract checkout page: the contract's cart
 *     - every other page, while a contract cart is open: the regular cart
 *     - no contract cart open: nothing is rewritten, the storefront behaves as stock
 *  2. On a contract checkout page the cart drop-in's cookie (DROPIN__CART__CART-ID) is
 *     kept in this tab only, so other tabs never see the contract's cart ID.
 *
 * This file must not import ./commerce.js (commerce.js imports it).
 */
import { getCookie } from '@dropins/tools/lib.js';
import { events } from '@dropins/tools/event-bus.js';
import { getRootPath } from '@dropins/tools/lib/aem/configs.js';
import {
  hasAnyRecord,
  loadRecord,
  saveRecord,
  watchRecords,
} from './service-contracts-registry.js';
import { fetchCustomerContracts } from './service-contracts-provider.js';

export const CONTRACTS_PATH = '/customer/service-contracts';
const CHECKOUT_PATH = '/checkout';
const LOGIN_PATH = '/customer/login';
const CART_COOKIE = 'DROPIN__CART__CART-ID';
const TOKEN_COOKIE = 'auth_dropin_user_token';
const CUSTOMER_CACHE_KEY = 'SERVICE_CONTRACTS__CUSTOMER';
const TAB_CART_KEY = 'SERVICE_CONTRACTS__TAB_CART';
const CART_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
// The customerCart field, with or without an alias in front (drop-ins use "cart: customerCart").
const CUSTOMER_CART_FIELD = /(\b[A-Za-z_]\w*\s*:\s*)?\bcustomerCart\b(?=\s*\{)/g;
// Away from the contracts page, the contracts are fetched again when they are older than this.
const SYNC_MAX_AGE_MS = 15 * 60 * 1000;

const emptyRecord = () => ({ version: 1, regularCartId: null, contracts: [] });

/* ------------------------------------------------------------------ state */

let core = null; // the storefront's shared GraphQL client
let customer = null; // { email, firstname, lastname } of the signed-in customer
let record = emptyRecord(); // the customer's registry record
let prepared = null; // promise of prepare()
let loaded = null; // promise of load()
let ensuring = null; // promise of ensureRegularCart()
let syncing = null; // promise of syncContracts()
let tabCookieInstalled = false;

const pageUrl = new URL(window.location.href);
const contractId = pageUrl.pathname.replace(/\/$/, '').endsWith(CHECKOUT_PATH)
  ? pageUrl.searchParams.get('contract')
  : null;

const onContractsPage = pageUrl.pathname.replace(/\/$/, '').endsWith(CONTRACTS_PATH);

// The cart this tab works on while it is a contract checkout page.
let tabCartId = null;
if (contractId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(TAB_CART_KEY) || 'null');
    if (saved?.contractId === contractId && CART_ID_PATTERN.test(saved.cartId)) {
      tabCartId = saved.cartId;
    }
  } catch (e) { /* resolved from the registry in prepare() */ }
}

/* ---------------------------------------------------------------- helpers */

const link = (path) => `${getRootPath().replace(/\/$/, '')}${path}`;
const now = () => new Date().toISOString();
const isLoggedIn = () => !!getCookie(TOKEN_COOKIE);
const openContracts = (r = record) => r.contracts.filter((c) => c.cartId);
const stop = () => new Promise(() => {}); // keeps the page from starting while it redirects

class BlockedRequest extends Error {}

/**
 * Sends a GraphQL request to Commerce without going through the pin hook.
 * @param {string} query
 * @param {Object} [variables]
 * @returns {Promise<{data: Object, errors: string[]}>}
 */
async function gql(query, variables = {}) {
  const { endpoint, fetchGraphQlHeaders } = core.getConfig();
  const token = getCookie(TOKEN_COOKIE);
  const response = await fetch(endpoint, {
    method: 'POST',
    cache: 'no-cache',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...fetchGraphQlHeaders,
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ query, variables }),
  });
  const reply = await response.json();
  return {
    data: reply?.data || {},
    errors: (reply?.errors || []).map((e) => e.message),
  };
}

/** Re-reads the record, applies a change and saves it (other tabs may have changed it). */
async function update(change) {
  if (!customer) throw new Error('Sign in to use service contracts.');
  record = await loadRecord(customer.email);
  const result = change(record);
  await saveRecord(customer.email, record);
  events.emit('service-contracts/changed', undefined);
  return result;
}

const findContract = (id, r = record) => r.contracts.find((c) => c.id === id);

/** True while "Order contract" is creating a contract cart (see orderContract). */
const isOpening = (r) => !!r.openingAt && Date.now() - Date.parse(r.openingAt) < 60000;

/** Clears the regular cart pin when no contract cart is open, or being opened, any more. */
function releasePinIfIdle(r) {
  if (openContracts(r).length === 0 && !isOpening(r)) r.regularCartId = null;
}

/* ------------------------------------------------- tab-only cart cookie */

/**
 * Keeps the cart drop-in's cookie inside this tab. The drop-in reads and writes
 * document.cookie; on a contract checkout page those reads and writes for the cart
 * cookie are answered from tabCartId, and the browser's real cookie is left alone.
 */
function installTabCartCookie() {
  const native = Object.getOwnPropertyDescriptor(Document.prototype, 'cookie');
  if (!native?.get || !native?.set) return false;

  Object.defineProperty(document, 'cookie', {
    configurable: true,
    enumerable: true,
    get() {
      const cookies = native.get.call(document)
        .split(';')
        .map((c) => c.trim())
        .filter((c) => c && !c.startsWith(`${CART_COOKIE}=`));
      if (tabCartId) cookies.push(`${CART_COOKIE}=${tabCartId}`);
      return cookies.join('; ');
    },
    set(value) {
      const text = String(value);
      if (text.trimStart().startsWith(`${CART_COOKIE}=`)) {
        const id = text.split(';')[0].slice(text.indexOf('=') + 1).trim();
        tabCartId = id || null;
        return;
      }
      native.set.call(document, text);
    },
  });
  return true;
}

/* ------------------------------------------------------- Commerce calls */

const CART_EXISTS = 'query SC_CART($id: String!) { cart(cart_id: $id) { id } }';
const NEW_CART = `mutation SC_NEW_CART($items: [CartItemInput!]!) {
  addProductsToNewCart(cartItems: $items) {
    cart { id is_virtual itemsV2 { items { uid } } }
    user_errors { code message }
  }
}`;
const REMOVE_ITEM = `mutation SC_REMOVE($in: RemoveItemFromCartInput) {
  removeItemFromCart(input: $in) { cart { id } }
}`;
const CLOSE_CART = 'mutation SC_CLOSE($id: String!) { setCartAsInactive(cartId: $id) { success error } }';
const SET_SHIPPING = `mutation SC_SHIP_TO($in: SetShippingAddressesOnCartInput) {
  setShippingAddressesOnCart(input: $in) { cart { id } }
}`;
const SET_BILLING = `mutation SC_BILL_TO($in: SetBillingAddressOnCartInput) {
  setBillingAddressOnCart(input: $in) { cart { id } }
}`;
const SET_QUOTE_TYPE = `mutation SC_SET_QUOTE_TYPE($cartId: String!) {
  setCustomAttributesOnCart(input: {
    cart_id: $cartId,
    custom_attributes: [{ attribute_code: "quote_type", value: "service_contract" }]
  }) {
    cart { id }
  }
}`;

/** A contract address in the form Commerce takes for a cart. Not saved to the address book. */
const toCartAddress = (address) => ({
  firstname: address.firstname,
  lastname: address.lastname,
  ...(address.company ? { company: address.company } : {}),
  street: address.street,
  city: address.city,
  ...(address.region ? { region: address.region } : {}),
  ...(address.postcode ? { postcode: address.postcode } : {}),
  country_code: address.countryCode,
  ...(address.telephone ? { telephone: address.telephone } : {}),
  save_in_address_book: false,
});

/**
 * Puts the contract's addresses on the contract's cart.
 * @param {string} cartId
 * @param {{shipping: Object|null, billing: Object}} addresses shipping is null for a cart
 * that has nothing to ship
 * @param {boolean} billToShipping true: no separate billing address, bill to the shipping one
 * @returns {Promise<string[]>} problems; empty when both addresses are on the cart
 */
async function setCartAddresses(cartId, addresses, billToShipping) {
  if (addresses.shipping) {
    const { data, errors } = await gql(SET_SHIPPING, {
      in: { cart_id: cartId, shipping_addresses: [{ address: toCartAddress(addresses.shipping) }] },
    });
    if (errors.length) return errors;
    if (!data?.setShippingAddressesOnCart?.cart?.id) {
      return ['The shipping address could not be set.'];
    }
  }
  const { data, errors } = await gql(SET_BILLING, {
    in: {
      cart_id: cartId,
      billing_address: addresses.shipping && billToShipping
        ? { same_as_shipping: true }
        : { address: toCartAddress(addresses.billing) },
    },
  });
  if (errors.length) return errors;
  if (!data?.setBillingAddressOnCart?.cart?.id) return ['The billing address could not be set.'];
  return [];
}

/**
 * @returns {Promise<boolean|null>} true: open, false: Commerce says it is not usable,
 * null: could not be checked (network problem)
 */
async function isCartOpen(id) {
  try {
    const { data, errors } = await gql(CART_EXISTS, { id });
    if (data?.cart?.id) return true;
    return errors.length ? false : null;
  } catch (e) {
    return null;
  }
}

async function closeCart(id) {
  try {
    await gql(CLOSE_CART, { id });
  } catch (e) {
    console.warn('Service contracts: could not close cart', e);
  }
}

async function tagContractCart(cartId) {
  try {
    await gql(SET_QUOTE_TYPE, { cartId });
  } catch (e) {
    console.warn('Service contracts: could not tag cart as service_contract', e);
  }
}

/**
 * Gives the customer a new, empty regular cart. Needed after the regular cart was
 * ordered while a contract cart is open: Commerce then has no regular cart, and the
 * sandbox has no call that creates an empty customer cart. So a cart is created with
 * one product (addProductsToNewCart, proven in check S3) and the product is removed.
 * @returns {Promise<string>} the new regular cart ID
 */
function ensureRegularCart() {
  if (!ensuring) {
    ensuring = (async () => {
      const skus = [...new Set(
        [...openContracts(), ...record.contracts].flatMap((c) => c.lines.map((l) => l.sku)),
      )];
      let cart = null;
      for (let i = 0; i < skus.length && !cart; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await gql(NEW_CART, { items: [{ sku: skus[i], quantity: 1 }] });
        cart = data?.addProductsToNewCart?.cart?.id ? data.addProductsToNewCart.cart : null;
      }
      if (!cart) throw new Error('A new regular cart could not be created.');

      const uids = (cart.itemsV2?.items || []).map((item) => item?.uid).filter(Boolean);
      for (let i = 0; i < uids.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await gql(REMOVE_ITEM, { in: { cart_id: cart.id, cart_item_uid: uids[i] } });
      }
      await update((r) => { r.regularCartId = cart.id; });
      console.info('Service contracts: new regular cart created', cart.id);
      return cart.id;
    })().finally(() => { ensuring = null; });
  }
  return ensuring;
}

/* -------------------------------------------------------------- the pin */

/**
 * Brings the customer and the record up to date. Another tab may have opened a contract
 * cart since this page loaded, also on a page that had no contracts when it loaded.
 */
async function refresh() {
  if (!isLoggedIn()) return;
  if (!customer) {
    if (!hasAnyRecord()) return;
    // eslint-disable-next-line no-use-before-define
    await load();
  }
  if (customer) record = await loadRecord(customer.email);
}

/** The cart a customerCart request on this page has to be answered with, or null. */
async function resolvePin() {
  if (contractId && tabCartId) return tabCartId;
  if (!customer) return null;
  if (record.regularCartId) return record.regularCartId;
  if (openContracts().length) return ensureRegularCart();
  return null;
}

/**
 * Before-hook on the shared GraphQL client. Every drop-in request passes through it.
 */
async function pinRequest(request) {
  if (typeof request?.body !== 'string') return request;
  if (!/customerCart|mergeCarts|reorderItems/.test(request.body)) return request;

  let payload;
  try {
    payload = JSON.parse(request.body);
  } catch (e) {
    return request;
  }
  const { query, variables } = payload;
  if (typeof query !== 'string') return request;

  await refresh();
  const contractCartIds = openContracts().map((c) => c.cartId);

  // Reorder adds to "the customer's cart", which is a contract cart while one is open.
  if (/\breorderItems\b/.test(query) && contractCartIds.length) {
    throw new BlockedRequest('Finish or discard the open service contract checkout before reordering.');
  }

  // A contract cart is never merged into another cart.
  if (/\bmergeCarts\b/.test(query)
    && Object.values(variables || {}).some((v) => contractCartIds.includes(v))) {
    throw new BlockedRequest('A service contract cart is not merged into the regular cart.');
  }

  CUSTOMER_CART_FIELD.lastIndex = 0;
  if (!CUSTOMER_CART_FIELD.test(query)) return request;

  // If the pin can't be resolved this throws, and the request is not sent: showing no
  // cart is better than showing a contract cart as the regular cart.
  const pin = await resolvePin();
  if (!pin) return request;
  if (!CART_ID_PATTERN.test(pin)) throw new BlockedRequest('Unexpected cart ID.');

  CUSTOMER_CART_FIELD.lastIndex = 0;
  const pinnedQuery = query.replace(
    CUSTOMER_CART_FIELD,
    (_match, alias) => `${alias || 'customerCart: '}cart(cart_id: "${pin}")`,
  );
  return { ...request, body: JSON.stringify({ ...payload, query: pinnedQuery }) };
}

/**
 * Installs the pin on the storefront's shared GraphQL client. Called by commerce.js as
 * soon as the client exists, before any drop-in starts.
 * @param {Object} fetchGraphQl CORE_FETCH_GRAPHQL
 */
export function installCartPin(fetchGraphQl) {
  core = fetchGraphQl;
  core.addBeforeHook(pinRequest);
  if (contractId) tabCookieInstalled = installTabCartCookie();
}

/* ------------------------------------------------------------ start-up */

async function loadCustomer() {
  const token = getCookie(TOKEN_COOKIE);
  if (!token) return null;
  const tag = token.slice(-16);
  try {
    const cached = JSON.parse(sessionStorage.getItem(CUSTOMER_CACHE_KEY) || 'null');
    if (cached?.tag === tag && cached.customer?.email) return cached.customer;
  } catch (e) { /* read it again */ }

  const { data } = await gql('query SC_CUSTOMER { customer { email firstname lastname } }');
  if (!data?.customer?.email) return null;
  const found = {
    email: data.customer.email.toLowerCase(),
    firstname: data.customer.firstname || '',
    lastname: data.customer.lastname || '',
  };
  sessionStorage.setItem(CUSTOMER_CACHE_KEY, JSON.stringify({ tag, customer: found }));
  return found;
}

/** Loads the customer and the customer's record, once per page. */
function load() {
  if (!loaded) {
    loaded = (async () => {
      customer = await loadCustomer();
      record = customer ? await loadRecord(customer.email) : emptyRecord();
      return !!customer;
    })();
  }
  return loaded;
}

/* ------------------------------------------- contracts from the provider */

/** A short fingerprint of the login token. Tells a new sign-in from the one last synced. */
const tokenTag = (token) => {
  let hash = 5381;
  for (let i = 0; i < token.length; i += 1) hash = (hash * 33 + token.charCodeAt(i)) % 4294967296;
  return String(hash);
};

/**
 * Brings the stored contracts in line with the provider's list.
 * - From the provider: which contracts exist, their names and addresses.
 * - Kept from the record: the products the customer added, the picked address, an open
 *   cart and the order numbers.
 * A contract the provider no longer lists is kept, marked as not listed (it is only
 * shown while its checkout is open).
 */
function mergeContracts(r, incoming) {
  const stored = new Map(r.contracts.map((c) => [c.id, c]));
  const listed = incoming.map((source) => {
    const contract = stored.get(source.id) || {
      id: source.id,
      createdAt: now(),
      updatedAt: now(),
      lines: [],
      cartId: null,
      orders: [],
    };
    stored.delete(source.id);
    contract.name = source.name;
    contract.addresses = source.addresses;
    contract.billingAddress = source.billingAddress;
    contract.listed = true;
    // The picked address has to be one the contract still has. A single address needs no picking.
    if (!contract.addresses.some((a) => a.id === contract.addressId)) {
      contract.addressId = contract.addresses.length === 1 ? contract.addresses[0].id : null;
    }
    return contract;
  });
  const notListed = [...stored.values()];
  notListed.forEach((contract) => { contract.listed = false; });
  r.contracts = [...listed, ...notListed];
}

/**
 * Fetches the customer's contracts from the provider and stores them.
 * @returns {Promise<void>} rejects with a message for the customer when they can't be loaded
 */
export function syncContracts() {
  if (!syncing) {
    syncing = (async () => {
      // eslint-disable-next-line no-use-before-define
      await prepareServiceContracts();
      await load();
      if (!customer) throw new Error('Sign in to see your service contracts.');
      const token = getCookie(TOKEN_COOKIE);
      const incoming = await fetchCustomerContracts(token, core.getConfig().endpoint);
      await update((r) => {
        mergeContracts(r, incoming);
        r.syncedAt = now();
        r.syncedBy = tokenTag(token);
      });
    })().finally(() => { syncing = null; });
  }
  return syncing;
}

/**
 * Fetches the contracts in the background when the customer has just signed in, or when
 * the stored list is older than SYNC_MAX_AGE_MS. Never holds up the page.
 */
function syncIfDue() {
  // Not on a contract checkout (its cart is already made), and not on the contracts
  // page (the contracts block fetches there itself, every time).
  if (contractId || onContractsPage || !isLoggedIn()) return;
  (async () => {
    await load();
    if (!customer) return;
    const token = getCookie(TOKEN_COOKIE);
    if (!token) return;
    const age = Date.now() - Date.parse(record.syncedAt);
    const fresh = record.syncedBy === tokenTag(token) && age >= 0 && age < SYNC_MAX_AGE_MS;
    if (!fresh) await syncContracts();
  })().catch((e) => {
    console.warn('Service contracts: the contracts were not refreshed.', e?.message);
  });
}

/* ---------------------------------------------------- carts in the record */

/**
 * Checks the carts in the record against Commerce, so that a cart that was ordered or
 * closed somewhere else doesn't keep a pin alive.
 */
async function verifyCarts() {
  const open = openContracts();
  if (!open.length && !record.regularCartId) return;

  const states = await Promise.all(open.map((c) => isCartOpen(c.cartId)));
  const closedIds = open.filter((_c, i) => states[i] === false).map((c) => c.cartId);
  const regularOpen = record.regularCartId ? await isCartOpen(record.regularCartId) : null;

  if (closedIds.length || regularOpen === false || !open.length) {
    await update((r) => {
      r.contracts.forEach((c) => { if (closedIds.includes(c.cartId)) c.cartId = null; });
      if (regularOpen === false) r.regularCartId = null;
      releasePinIfIdle(r);
    });
  }
  if (openContracts().length && !record.regularCartId) await ensureRegularCart();
}

/** The shared cart cookie never holds a contract cart on a regular page. */
function repairSharedCookie() {
  const cookieCart = getCookie(CART_COOKIE);
  if (!cookieCart || !openContracts().some((c) => c.cartId === cookieCart)) return;
  console.warn('Service contracts: the cart cookie held a contract cart. Restoring the regular cart.');
  document.cookie = record.regularCartId
    ? `${CART_COOKIE}=${record.regularCartId}; path=/`
    : `${CART_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/`;
}

async function onOrderPlaced(order) {
  try {
    await refresh();
    if (!customer) return;
    if (contractId) {
      await update((r) => {
        const contract = findContract(contractId, r);
        if (contract) {
          contract.cartId = null;
          contract.updatedAt = now();
          contract.orders = [{ number: order?.number || '', placedAt: now() }, ...(contract.orders || [])];
        }
        releasePinIfIdle(r);
      });
      sessionStorage.removeItem(TAB_CART_KEY);
    } else if (record.regularCartId) {
      // The regular cart was ordered while a contract cart is open. The next request for
      // the customer's cart creates a new regular cart (ensureRegularCart).
      await update((r) => {
        r.regularCartId = null;
        releasePinIfIdle(r);
      });
    }
  } catch (e) {
    console.error('Service contracts: could not record the order', e);
  }
}

function listen() {
  events.on('order/placed', onOrderPlaced);
  events.on('authenticated', (authenticated) => {
    if (authenticated) {
      // Signed in (on this page, or the page was opened signed in): get the contracts.
      Promise.resolve(loaded).catch(() => {}).then(() => {
        if (!customer) loaded = null; // signed in on this page: look the customer up again
        syncIfDue();
      });
      return;
    }
    customer = null;
    record = emptyRecord();
    loaded = null;
    sessionStorage.removeItem(CUSTOMER_CACHE_KEY);
  });
  watchRecords(async () => {
    await refresh();
    events.emit('service-contracts/changed', undefined);
  });
}

async function prepare() {
  listen();

  if (contractId && !isLoggedIn()) {
    window.location.replace(link(LOGIN_PATH));
    return stop();
  }
  if (!isLoggedIn()) return undefined;
  // Nothing stored in this browser: no pin is needed, the page doesn't wait for anything.
  if (!contractId && !hasAnyRecord()) {
    syncIfDue();
    return undefined;
  }

  await load();
  if (customer) await verifyCarts();

  if (contractId) {
    const contract = findContract(contractId);
    // A contract checkout needs an open cart with the contract's address on it.
    if (!customer || !contract?.cartId || !contract.cartAddresses || !tabCookieInstalled) {
      window.location.replace(link(CONTRACTS_PATH));
      return stop();
    }
    tabCartId = contract.cartId;
    sessionStorage.setItem(TAB_CART_KEY, JSON.stringify({ contractId, cartId: tabCartId }));
  } else {
    repairSharedCookie();
    syncIfDue();
  }
  return undefined;
}

/**
 * Gets the pin ready before the drop-ins start. Called by commerce.js once the GraphQL
 * endpoint is set.
 * @returns {Promise<void>}
 */
export function prepareServiceContracts() {
  if (!prepared) {
    prepared = prepare().catch((e) => {
      console.error('Service contracts: start-up failed', e);
    });
  }
  return prepared;
}

/* ------------------------------------------------------------ public API */

/** @returns {boolean} true on /checkout?contract=<id> */
export function isContractCheckout() {
  return !!contractId;
}

/** @returns {Object|null} the contract being checked out on this page */
export function getCheckoutContract() {
  return contractId ? findContract(contractId) || null : null;
}

/** @returns {string} where "back to the cart" goes on this page */
export function getCartPath() {
  return contractId ? CONTRACTS_PATH : '/cart';
}

/**
 * The signed-in customer's contracts as last fetched (see syncContracts), with the
 * products the customer added. A contract the provider no longer lists is only returned
 * while its checkout is open, so that the checkout can be finished or discarded.
 * @returns {Promise<Object[]>}
 */
export async function getContracts() {
  await prepareServiceContracts();
  await load();
  if (customer) record = await loadRecord(customer.email);
  return record.contracts
    .filter((c) => c.listed || c.cartId)
    .map((c) => JSON.parse(JSON.stringify(c)));
}

/** @returns {Object|null} the signed-in customer, after getContracts() */
export function getContractCustomer() {
  return customer;
}

/**
 * Closes the contract's open cart, if it has one. Used when the contract's lines change
 * and when a checkout is discarded.
 */
export async function discardContractCart(id) {
  const cartId = findContract(id)?.cartId;
  if (!cartId) return;
  await closeCart(cartId);
  await update((r) => {
    const contract = findContract(id, r);
    if (contract) contract.cartId = null;
    releasePinIfIdle(r);
  });
}

/**
 * Picks the company address a contract is ordered to. An unfinished checkout of the
 * contract is closed, because its cart carries the address picked before.
 * @param {string} id contract number
 * @param {string} addressId one of the contract's address IDs; empty for "none"
 */
export async function selectContractAddress(id, addressId) {
  const wanted = String(addressId || '');
  const current = findContract(id);
  if (!current) throw new Error('The contract was not found.');
  if (wanted && !(current.addresses || []).some((a) => a.id === wanted)) {
    throw new Error('Select one of the addresses of this contract.');
  }
  if ((current.addressId || '') === wanted) return undefined;
  await discardContractCart(id);
  return update((r) => {
    const contract = findContract(id, r);
    if (!contract) throw new Error('The contract was not found.');
    contract.addressId = wanted || null;
    contract.updatedAt = now();
  });
}

async function changeLines(id, change) {
  await discardContractCart(id);
  return update((r) => {
    const contract = findContract(id, r);
    if (!contract) throw new Error('The contract was not found.');
    change(contract);
    contract.updatedAt = now();
  });
}

const cleanQuantity = (quantity) => {
  const value = Number(quantity);
  if (!Number.isFinite(value) || value <= 0) throw new Error('Enter a quantity above 0.');
  return value;
};

export async function addContractLine(id, { sku, quantity, name }) {
  const cleanSku = String(sku || '').trim();
  if (!cleanSku) throw new Error('Enter a part number.');
  const qty = cleanQuantity(quantity);
  return changeLines(id, (contract) => {
    const line = contract.lines.find((l) => l.sku.toLowerCase() === cleanSku.toLowerCase());
    if (line) line.quantity += qty;
    else contract.lines.push({ sku: cleanSku, quantity: qty, name: name || cleanSku });
  });
}

export async function updateContractLine(id, sku, quantity) {
  const qty = cleanQuantity(quantity);
  return changeLines(id, (contract) => {
    const line = contract.lines.find((l) => l.sku === sku);
    if (line) line.quantity = qty;
  });
}

export async function removeContractLine(id, sku) {
  return changeLines(id, (contract) => {
    contract.lines = contract.lines.filter((l) => l.sku !== sku);
  });
}

/** A contract address with a person's name on it (Commerce asks for one on every address). */
function withContactName(address) {
  const named = address.firstname && address.lastname;
  return {
    ...address,
    firstname: named ? address.firstname : customer.firstname || 'Contract',
    lastname: named ? address.lastname : customer.lastname || 'Customer',
  };
}

/**
 * Builds the contract's cart, puts the picked address on it and returns the page
 * address of the checkout for it.
 * @param {string} id contract number
 * @returns {Promise<string>} path of the contract checkout, e.g. /checkout?contract=0210004499
 */
export async function orderContract(id) {
  await load();
  if (!customer) throw new Error('Sign in to order a contract.');
  record = await loadRecord(customer.email);
  const contract = findContract(id);
  if (!contract) throw new Error('The contract was not found.');
  if (!contract.listed) throw new Error('This contract is no longer in your list of contracts.');
  if (!contract.lines.length) throw new Error('Add at least one product to the contract first.');
  const picked = (contract.addresses || []).find((a) => a.id === contract.addressId);
  if (!picked) throw new Error('Select a company address for this contract first.');
  const sameBilling = !contract.billingAddress;
  const addresses = {
    shipping: withContactName(picked),
    billing: withContactName(contract.billingAddress || picked),
  };

  // 1. Remember the regular cart BEFORE the contract cart exists, so that every other
  //    tab is pinned to it from the first moment.
  //    While no contract cart is open, customerCart is the regular cart.
  if (!record.regularCartId && !openContracts().length) {
    const { data, errors } = await gql('query SC_REGULAR { customerCart { id } }');
    const regularCartId = data?.customerCart?.id;
    if (!regularCartId) throw new Error(errors.join(' ') || 'Your cart could not be read.');
    await update((r) => {
      r.regularCartId = regularCartId;
      r.openingAt = now();
    });
  } else {
    await update((r) => { r.openingAt = now(); });
    if (!record.regularCartId) await ensureRegularCart();
  }

  // 2. An earlier, unfinished checkout of this contract is replaced.
  if (contract.cartId) await discardContractCart(id);

  // 3. The contract's own cart, with the contract's address on it.
  let cartId = null;
  let problems = [];
  try {
    const { data, errors } = await gql(NEW_CART, {
      items: contract.lines.map((l) => ({ sku: l.sku, quantity: l.quantity })),
    });
    const out = data?.addProductsToNewCart;
    cartId = out?.cart?.id || null;
    problems = [...errors, ...(out?.user_errors || []).map((e) => e?.message).filter(Boolean)];
    if (cartId && !CART_ID_PATTERN.test(cartId)) problems.push('Unexpected cart ID.');
    if (cartId && !problems.length) {
      // A cart with nothing to ship (only virtual products) takes a billing address only.
      if (out.cart.is_virtual) addresses.shipping = null;
      problems = await setCartAddresses(cartId, addresses, sameBilling);
    }
  } catch (e) {
    problems = [e.message];
  }

  if (!cartId || problems.length) {
    // Some products or the address were refused: don't keep a half-prepared cart.
    if (cartId && CART_ID_PATTERN.test(cartId)) await closeCart(cartId);
    await update((r) => {
      delete r.openingAt;
      releasePinIfIdle(r);
    });
    throw new Error(problems.join(' ') || 'The contract cart could not be created.');
  }

  await tagContractCart(cartId);

  await update((r) => {
    const target = findContract(id, r);
    target.cartId = cartId;
    target.cartAddresses = addresses; // what the checkout page shows, exactly as put on the cart
    target.updatedAt = now();
    delete r.openingAt;
  });
  sessionStorage.setItem(TAB_CART_KEY, JSON.stringify({ contractId: id, cartId }));
  return `${CHECKOUT_PATH}?contract=${encodeURIComponent(id)}`;
}

/**
 * Checkout address of a contract whose cart is already open (an unfinished checkout).
 * @returns {string|null}
 */
export function resumeContractCheckout(id) {
  const contract = findContract(id);
  if (!contract?.cartId) return null;
  if (!contract.cartAddresses) {
    throw new Error('This checkout was started without a contract address. Discard it and order the contract again.');
  }
  sessionStorage.setItem(TAB_CART_KEY, JSON.stringify({ contractId: id, cartId: contract.cartId }));
  return `${CHECKOUT_PATH}?contract=${encodeURIComponent(id)}`;
}

/**
 * The addresses of the contract checkout on this page, as they were put on its cart.
 * @returns {{shipping: Object|null, billing: Object}|null} null on a regular page
 */
export function getCheckoutAddresses() {
  const contract = getCheckoutContract();
  return contract?.cartId && contract.cartAddresses ? contract.cartAddresses : null;
}

/**
 * Service Contracts registry: where the storefront keeps what it knows about a
 * customer's contracts.
 *
 * Which contracts exist, their names and their addresses come from the contract
 * provider (service-contracts-provider.js) and are stored here as last fetched. What the
 * customer does with a contract is stored here only: the products added, the address
 * picked, an open checkout cart and the order numbers.
 *
 * POC storage: the browser's localStorage, one record per customer email.
 * It is shared by the tabs of one browser and is NOT visible on another device.
 * The App Builder registry replaces this file later; the three functions below
 * are the whole interface the storefront uses.
 *
 * Record shape:
 * {
 *   version: 1,
 *   regularCartId: string|null,   // the regular cart, kept while a contract cart is open
 *   syncedAt, syncedBy,           // when the contracts were last fetched, and for which sign-in
 *   contracts: [{
 *     id,                         // the provider's contract number
 *     name,                       // from the provider
 *     addresses: [{ id, company, firstname, lastname, street: [], city, region, postcode,
 *                   countryCode, telephone }],   // from the provider
 *     billingAddress: {...}|null, // from the provider; null = bill to the picked address
 *     listed: boolean,            // false: the provider no longer lists this contract
 *     addressId: string|null,     // the address the customer picked
 *     lines: [{ sku, quantity, name }],
 *     cartId: string|null,        // the contract's open cart (only while it is being checked out)
 *     cartAddresses: { shipping, billing },  // the addresses put on that cart
 *     orders: [{ number, placedAt }],
 *     createdAt, updatedAt,
 *   }],
 * }
 */

const STORAGE_KEY = 'SERVICE_CONTRACTS__REGISTRY';

const emptyRecord = () => ({ version: 1, regularCartId: null, contracts: [] });

function readAll() {
  try {
    const all = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
    return all && typeof all === 'object' ? all : {};
  } catch (e) {
    return {};
  }
}

/**
 * True when this browser holds contracts for any customer.
 * Lets pages skip the customer lookup when there is nothing to protect.
 * @returns {boolean}
 */
export function hasAnyRecord() {
  return Object.values(readAll()).some((r) => r?.contracts?.length > 0);
}

/**
 * Loads the record of one customer.
 * @param {string} customerKey the customer's email
 * @returns {Promise<Object>} the record (an empty one if none exists)
 */
export async function loadRecord(customerKey) {
  const record = readAll()[customerKey];
  return record ? { ...emptyRecord(), ...record } : emptyRecord();
}

/**
 * Saves the record of one customer.
 * @param {string} customerKey the customer's email
 * @param {Object} record the full record
 * @returns {Promise<void>}
 */
export async function saveRecord(customerKey, record) {
  const all = readAll();
  all[customerKey] = record;
  localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
}

/**
 * Calls back when another tab of this browser changes the registry.
 * @param {Function} callback called without arguments
 */
export function watchRecords(callback) {
  window.addEventListener('storage', (e) => {
    if (e.key === STORAGE_KEY) callback();
  });
}

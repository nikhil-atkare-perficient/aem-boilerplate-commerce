/**
 * Service Contracts: where a customer's contracts and their addresses come from.
 *
 * The contracts belong to a third-party system. The storefront never calls that system
 * itself. It asks the App Builder action "customer-contracts", which checks the
 * customer's login token with Commerce, calls the third-party API with its API key and
 * returns the contracts:
 *
 *   storefront -> API Mesh (/app-builder/customer-contracts) -> App Builder action
 *     -> Commerce (who is this customer?) and the contract provider (their contracts)
 *
 * Endpoint: the config value "service-contracts-endpoint". When it is not set, the
 * action is looked for on the host of the Commerce endpoint, under
 * /app-builder/customer-contracts.
 *
 * This file must not import ./commerce.js (commerce.js imports service-contracts.js).
 */
import { getConfigValue } from '@dropins/tools/lib/aem/configs.js';

const ACTION_PATH = '/app-builder/customer-contracts';
const TIMEOUT_MS = 15000;
// A contract number is used in the page address (/checkout?contract=<number>).
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const text = (value) => (value === undefined || value === null ? '' : String(value).trim());

/**
 * @param {string} commerceEndpoint the storefront's Commerce GraphQL endpoint
 * @returns {string|null} address of the "customer-contracts" action
 */
export function getContractsEndpoint(commerceEndpoint) {
  const configured = text(getConfigValue('service-contracts-endpoint'));
  if (configured) return configured;
  try {
    return new URL(ACTION_PATH, commerceEndpoint).href;
  } catch (e) {
    return null;
  }
}

/** @returns {Object|null} the address with every field as text, or null if it can't be used */
function cleanAddress(address) {
  if (!address || typeof address !== 'object') return null;
  const clean = {
    id: text(address.id),
    company: text(address.company),
    firstname: text(address.firstname),
    lastname: text(address.lastname),
    street: (Array.isArray(address.street) ? address.street : [address.street])
      .map(text)
      .filter(Boolean),
    city: text(address.city),
    region: text(address.region),
    postcode: text(address.postcode),
    countryCode: text(address.countryCode),
    telephone: text(address.telephone),
  };
  const usable = clean.id && clean.street.length && clean.city && clean.countryCode;
  return usable ? clean : null;
}

/**
 * Keeps what the storefront uses from the action's answer and drops entries it can't use.
 * @param {Object[]} list
 * @returns {{id: string, name: string, addresses: Object[], billingAddress: Object|null}[]}
 */
export function cleanContracts(list) {
  const contracts = [];
  (Array.isArray(list) ? list : []).forEach((entry) => {
    const id = text(entry?.number);
    if (!ID_PATTERN.test(id) || contracts.some((c) => c.id === id)) return;
    const addresses = [];
    (Array.isArray(entry.addresses) ? entry.addresses : []).forEach((address) => {
      const clean = cleanAddress(address);
      if (clean && !addresses.some((a) => a.id === clean.id)) addresses.push(clean);
    });
    contracts.push({
      id,
      name: text(entry.name) || `Contract ${id}`,
      addresses,
      billingAddress: cleanAddress(entry.billingAddress),
    });
  });
  return contracts;
}

/**
 * Loads the signed-in customer's contracts.
 * @param {string} token the customer's login token
 * @param {string} commerceEndpoint the storefront's Commerce GraphQL endpoint
 * @returns {Promise<Object[]>} see cleanContracts
 */
export async function fetchCustomerContracts(token, commerceEndpoint) {
  const endpoint = getContractsEndpoint(commerceEndpoint);
  if (!endpoint) throw new Error('The service contracts endpoint is not set up.');
  if (!token) throw new Error('Sign in to see your service contracts.');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'GET',
      cache: 'no-store',
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
  } catch (e) {
    throw new Error('Your contracts could not be loaded. Try again in a moment.');
  } finally {
    clearTimeout(timer);
  }

  if (response.status === 401) throw new Error('Sign in again to see your service contracts.');
  let body = null;
  try {
    body = await response.json();
  } catch (e) { /* reported below */ }
  if (!response.ok || !Array.isArray(body?.contracts)) {
    throw new Error('Your contracts could not be loaded. Try again in a moment.');
  }
  return cleanContracts(body.contracts);
}

/* ------------------------------------------------- showing an address */

function countryName(code) {
  try {
    return new Intl.DisplayNames(undefined, { type: 'region' }).of(code) || code;
  } catch (e) {
    return code;
  }
}

const cityLine = (address) => [
  [address.city, address.region].filter(Boolean).join(', '),
  address.postcode,
].filter(Boolean).join(' ');

/**
 * An address on one line, for a list of addresses to choose from.
 * @param {Object} address
 * @returns {string} e.g. "Meridian Industrial Services, 120 Harbor Way, Brooklyn, NY 11201"
 */
export function addressSummary(address) {
  if (!address) return '';
  return [address.company, address.street?.[0], cityLine(address)].filter(Boolean).join(', ');
}

/**
 * An address as the lines of an address card.
 * @param {Object} address
 * @returns {string[]} company, contact person, street lines, city line, country, telephone
 */
export function addressLines(address) {
  if (!address) return [];
  return [
    address.company,
    [address.firstname, address.lastname].filter(Boolean).join(' '),
    ...(address.street || []),
    cityLine(address),
    countryName(address.countryCode),
    address.telephone,
  ].filter(Boolean);
}

/**
 * Service Contracts: the address section of a contract checkout (/checkout?contract=...).
 *
 * The shipping and billing address of a contract come from the contract provider and
 * are already on the contract's cart when this page opens. They are shown as plain
 * text: there is no address form, no address list and no "bill to shipping" box, so
 * the customer has nothing to add or edit.
 */
import { addressLines } from '../../scripts/service-contracts-provider.js';

function addressCard(title, address) {
  const section = document.createElement('div');
  section.className = 'checkout-contract-addresses__address';

  const heading = document.createElement('h2');
  heading.className = 'checkout-contract-addresses__title';
  heading.textContent = title;

  const card = document.createElement('address');
  card.className = 'checkout-contract-addresses__card';
  addressLines(address).forEach((line) => {
    const span = document.createElement('span');
    span.textContent = line;
    card.append(span);
  });

  section.append(heading, card);
  return section;
}

/**
 * Shows the contract's addresses in the checkout's address section.
 * @param {HTMLElement} $container the checkout's shipping address container
 * @param {{shipping: Object|null, billing: Object}|null} addresses as put on the cart;
 * shipping is null when the cart has nothing to ship
 * @returns {HTMLElement} the rendered element
 */
export default function renderContractAddresses($container, addresses) {
  const wrapper = document.createElement('div');
  wrapper.className = 'checkout-contract-addresses';

  if (addresses?.shipping) wrapper.append(addressCard('Shipping address', addresses.shipping));
  if (addresses?.billing) wrapper.append(addressCard('Billing address', addresses.billing));

  const note = document.createElement('p');
  note.className = 'checkout-contract-addresses__note';
  note.textContent = 'These addresses come from the contract and can\'t be changed here.';
  wrapper.append(note);

  $container.replaceChildren(wrapper);
  return wrapper;
}

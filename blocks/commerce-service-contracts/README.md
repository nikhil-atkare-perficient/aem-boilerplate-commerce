# Commerce Service Contracts

Lists the signed-in customer's service contracts. The contracts, and the company addresses of each contract, come from a third-party system. The customer adds part numbers (SKUs) and quantities to a contract, selects one of its addresses and orders it on its own, separately from the shopping cart.

## Features

- Fetches the customer's contracts and their addresses every time the page opens. Shows a message with "Try again" when they can't be loaded.
- Add a product by part number and quantity, change the quantity, remove a product.
- "Company address" list per contract. A contract with one address has it selected already.
- "Order contract" is available once the contract has a product and an address. It builds a cart for the contract with that address on it and opens `/checkout?contract=<contract number>`, where the address is shown read-only.
- Shows an unfinished contract checkout ("Continue checkout", "Discard checkout") and the contract's placed orders.
- The customer can't create, rename or delete a contract.

## Configuration

The block has no options. The storefront config value `service-contracts-endpoint` is the address of the App Builder action `customer-contracts`. When it is not set, the action is looked for on the host of the Commerce endpoint, under `/app-builder/customer-contracts`.

## Integration

- Requires a signed-in customer; otherwise it redirects to the login page.
- Contract data and the cart handling live in `/scripts/service-contracts.js`. The call for the contracts is in `/scripts/service-contracts-provider.js`. Storage is in `/scripts/service-contracts-registry.js` (browser storage in the POC).
- Product names and prices come from the Catalog Service (`CS_FETCH_GRAPHQL`).
- Page: `/customer/service-contracts`, with a link in `/customer/sidebar-fragment`.

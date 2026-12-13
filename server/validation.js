import { ValidationError } from './errors.js';
import { isShippingCountrySupported } from './services/makecommerceShippingService.js';

function validatedCourierAddress(address) {
  const fields = ['street', 'city', 'postcode'];
  if (!address || fields.some((field) => typeof address[field] !== 'string' || !address[field].trim())) {
    throw new ValidationError('Lūdzu, norādi kurjera piegādes adresi: iela, pilsēta un pasta indekss.');
  }
  const normalized = Object.fromEntries(fields.map((field) => [field, address[field].trim()]));
  if (!/^[\p{L}\d][\p{L}\d -]{1,11}$/u.test(normalized.postcode)) throw new ValidationError('Nederīgs pasta indekss.');
  return normalized;
}

export function validateOrder(input) {
  if (!input || !input.customer || !input.delivery || !Array.isArray(input.items) || input.items.length === 0) {
    throw new ValidationError('Pasūtījumam nepieciešami klienta, piegādes un preču dati.');
  }
  const requiredCustomer = ['firstName', 'lastName', 'email', 'phone'];
  if (requiredCustomer.some((field) => typeof input.customer[field] !== 'string' || !input.customer[field].trim())) {
    throw new ValidationError('Lūdzu, aizpildi visus kontaktinformācijas laukus.');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.customer.email)) throw new ValidationError('Nederīga e-pasta adrese.');
  if (typeof input.delivery.method !== 'string' || typeof input.delivery.location !== 'string' || !input.delivery.location.trim()) {
    throw new ValidationError('Izvēlies piegādes veidu un vietu.');
  }
  if (!isShippingCountrySupported(input.delivery.country)) {
    throw new ValidationError('Izvēlies piegādes valsti, uz kuru tiek nodrošināta piegāde.');
  }
  if (/courier|kurjer/i.test(input.delivery.method)) validatedCourierAddress(input.delivery.address);
  if (input.termsAccepted !== true || input.privacyAccepted !== true) {
    throw new ValidationError('Lai turpinātu, jāpiekrīt lietošanas noteikumiem un privātuma politikai.');
  }
  if (input.items.length > 50) {
    throw new ValidationError('Pasūtījumā ir pārāk daudz preču.');
  }
  if (input.items.some((item) => !item || !Number.isInteger(item.productId) || item.productId < 1 || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 100)) {
    throw new ValidationError('Pasūtījumā ir nederīga prece vai daudzums.');
  }
  if (input.items.reduce((sum, item) => sum + item.quantity, 0) > 100) {
    throw new ValidationError('Pasūtījumā ir pārāk daudz preču.');
  }
}

export async function canonicalizeDelivery(delivery, selectedOption, loadPickupPoints) {
  const { id: method, type, service } = selectedOption;
  const { country } = delivery;
  const result = { method, country, ...(service ? { service } : {}) };
  if (type === 'courier') {
    const address = validatedCourierAddress(delivery.address);
    const location = `${address.street}, ${address.city}, ${address.postcode}`;
    return { ...result, location, locationLabel: location, address };
  }
  if (type !== 'pickuppoint') throw new ValidationError('Nederīgs piegādes veids.');

  const points = await loadPickupPoints(method, country);
  const point = points.find((entry) => entry.id === delivery.location.trim());
  if (!point) throw new ValidationError('Izvēlētais pakomāts šim piegādes veidam nav pieejams.');
  const locationLabel = point.name || point.address || point.id;
  const address = { street: point.address || locationLabel, city: point.city, postcode: point.postcode };
  return { ...result, location: point.id, locationLabel, address };
}

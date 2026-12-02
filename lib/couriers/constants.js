export const COURIER_IDS = ['pathao', 'steadfast', 'redx', 'sundarban', 'other'];

export const COURIER_LABELS = {
  pathao: 'Pathao',
  steadfast: 'Steadfast',
  redx: 'RedX',
  sundarban: 'Sundarban Courier',
  other: 'Other',
};

export function defaultTrackingUrl(courier, trackingId, phone = null) {
  if (!courier || !trackingId) return null;
  const id = encodeURIComponent(String(trackingId).trim());
  switch (courier) {
    case 'pathao': {
      const phoneParam = phone
        ? `&phone=${encodeURIComponent(String(phone).trim())}`
        : '';
      return `https://merchant.pathao.com/tracking?consignment_id=${id}${phoneParam}`;
    }
    case 'steadfast':
      return `https://steadfast.com.bd/t/${id}`;
    case 'redx':
      return `https://redx.com.bd/track/${id}`;
    default:
      return null;
  }
}

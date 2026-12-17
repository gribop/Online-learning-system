import { invalid, uuid } from './http.mjs';

export function exactObject(value, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))) {
    throw invalid('Ожидаемые поля: ' + fields.join(', ') + '.');
  }
  return value;
}

export function integer(value, label, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw invalid(label + ' должен быть целым числом в диапазоне от ' + min + ' до ' + max + '.');
  }
  return value;
}

const time = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const days = new Set(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
export function schedule(value) {
  if (!Array.isArray(value) || value.length === 0) throw invalid('Расписание должно содержать хотя бы одно занятие.');
  for (const slot of value) {
    exactObject(slot, ['day', 'start', 'end', 'room']);
    if (!days.has(slot.day) || typeof slot.start !== 'string' || typeof slot.end !== 'string' ||
        !time.test(slot.start) || !time.test(slot.end) || slot.start >= slot.end ||
        typeof slot.room !== 'string' || !slot.room.trim()) {
      throw invalid('Проверьте день, аудиторию и время занятия. Начало должно предшествовать концу.');
    }
  }
  return value;
}
export function dateTime(value) {
  const match = typeof value === 'string' && /^(\d{4})-(\d\d)-(\d\d)[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-]\d\d:\d\d)$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value)) ||
      new Date(match[1] + '-' + match[2] + '-' + match[3] + 'T00:00:00Z').toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw invalid('Укажите дату и время в формате RFC 3339.');
  }
  return value;
}

export function idempotencyKey(req) {
  return uuid(req.headers['idempotency-key'], 'Idempotency-Key');
}

export function pagination(url) {
  function query(name, fallback, max) {
    const values = url.searchParams.getAll(name);
    if (!values.length) return fallback;
    if (values.length !== 1 || !/^[1-9]\d*$/.test(values[0])) throw invalid('Некорректный параметр ' + name + '.');
    return integer(Number(values[0]), name, 1, max);
  }
  const size = query('size', 20, 100);
  const page = query('page', 1, Math.floor(Number.MAX_SAFE_INTEGER / size));
  return { page, size, offset: (page - 1) * size };
}
export const pageResult = (items, { page, size }, total) => ({ items, page, size, total });

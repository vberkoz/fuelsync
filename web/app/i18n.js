const dict = {
  en: {
    'nav.vehicles': 'Vehicles',
    'nav.refills': 'Refills',
    'nav.expenses': 'Expenses',
    'nav.analytics': 'Analytics',
    'nav.reminders': 'Reminders',
    'nav.settings': 'Settings',
    'nav.logout': 'Logout',
    'common.save': 'Save',
    'common.cancel': 'Cancel',
    'common.edit': 'Edit',
    'common.delete': 'Delete',
    'common.add': 'Add',
    'common.loading': 'Loading...',
    'common.exportCsv': 'Export CSV',
    'common.loadMore': 'Load More',
    'common.noVehicle': 'Add or select a vehicle first.',
    'vehicles.title': 'Vehicles',
    'vehicles.add': 'Add Vehicle',
    'vehicles.empty': 'No vehicles yet. Add your first vehicle!',
    'refills.title': 'Refills',
    'refills.add': 'Add Refill',
    'refills.empty': 'No refills yet.',
    'expenses.title': 'Expenses',
    'expenses.add': 'Add Expense',
    'expenses.empty': 'No expenses yet.',
    'analytics.title': 'Analytics',
    'reminders.title': 'Reminders',
    'reminders.add': 'Add Reminder',
    'reminders.empty': 'No reminders yet.',
    'settings.title': 'Settings & Profile'
  },
  uk: {
    'nav.vehicles': 'Автомобілі',
    'nav.refills': 'Заправки',
    'nav.expenses': 'Витрати',
    'nav.analytics': 'Аналітика',
    'nav.reminders': 'Нагадування',
    'nav.settings': 'Налаштування',
    'nav.logout': 'Вийти',
    'common.save': 'Зберегти',
    'common.cancel': 'Скасувати',
    'common.edit': 'Редагувати',
    'common.delete': 'Видалити',
    'common.add': 'Додати',
    'common.loading': 'Завантаження...',
    'common.exportCsv': 'Експорт CSV',
    'common.loadMore': 'Завантажити ще',
    'common.noVehicle': 'Спочатку додайте або оберіть автомобіль.',
    'vehicles.title': 'Автомобілі',
    'vehicles.add': 'Додати авто',
    'vehicles.empty': 'Автомобілів ще немає.',
    'refills.title': 'Заправки',
    'refills.add': 'Додати заправку',
    'refills.empty': 'Заправок ще немає.',
    'expenses.title': 'Витрати',
    'expenses.add': 'Додати витрату',
    'expenses.empty': 'Витрат ще немає.',
    'analytics.title': 'Аналітика',
    'reminders.title': 'Нагадування',
    'reminders.add': 'Додати нагадування',
    'reminders.empty': 'Нагадувань ще немає.',
    'settings.title': 'Налаштування та профіль'
  }
};

export function getLang() {
  return localStorage.getItem('lang') || 'en';
}

export function setLang(lang) {
  localStorage.setItem('lang', lang);
}

export function t(key) {
  const lang = getLang();
  return dict[lang]?.[key] || dict.en[key] || key;
}

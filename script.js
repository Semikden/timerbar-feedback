/* ==========================================================================
   Таймер-бар · книга отзывов — клиентская логика
   - маска телефона (+7 и другие коды стран)
   - проверка полей и согласия
   - счётчик символов (у предела — красный)
   - отправка POST /api/feedback (без демо-режима и mailto)
   - окно «Спасибо!» (открывается только после ответа сервера)
   - ошибки полей (400 с details), лимит частоты (429), ошибка сети/сервера
   ========================================================================== */

(function () {
  'use strict';

  /* ====== НАСТРОЙКИ ================================================ */

  // Адрес сайта, на который ведёт «← Вернуться на сайт» (пока тестовый)
  var SITE_URL = 'https://timerbar-site.pages.dev/';

  // Адрес приёма обращений (Cloudflare Pages Function: functions/api/feedback.js)
  var ENDPOINT = '/api/feedback';

  var PHONE = '+7 (86133) 3-99-99';
  var SEND_ERROR_TEXT =
    'Не удалось отправить. Попробуйте ещё раз или позвоните: ' + PHONE + '.';

  var COUNTER_NEAR_LIMIT = 1900; // с этого числа символов счётчик красный

  var TYPE_LABEL = {
    complaint: 'Жалоба',
    suggestion: 'Предложение',
    gratitude: 'Благодарность',
    review: 'Отзыв'
  };

  var MESSAGES = {
    nameRequired: 'Укажите имя',
    phoneRequired: 'Укажите телефон',
    typeRequired: 'Выберите тип обращения',
    messageRequired: 'Опишите ситуацию',
    consentRequired: 'Нужно согласие на обработку данных',
    privacySoon: 'Страница политики конфиденциальности скоро появится.'
  };

  /* ====== DOM ====================================================== */

  var form = document.getElementById('feedbackForm');
  var submitBtn = document.getElementById('submitBtn');
  var submitLabel = document.getElementById('submitLabel');
  var messageEl = document.getElementById('message');
  var counter = document.getElementById('counter');
  var counterWrap = document.getElementById('counterWrap');
  var consentInput = document.getElementById('consent');
  var consentWrap = document.getElementById('consentWrap');
  var modalEl = document.getElementById('successModal');
  var formError = document.getElementById('formError');
  var toast = document.getElementById('toast');
  var toastText = document.getElementById('toastText');
  var toastClose = document.getElementById('toastClose');
  var backLink = document.getElementById('backLink');
  var privacyLink = document.getElementById('privacyLink');

  var state = {
    submitting: false,
    formStartedAt: Date.now(),
    toastTimer: null
  };

  /* ====== ПОМОЩНИКИ ================================================ */

  function fieldEl(name) {
    return form.querySelector('[name="' + name + '"]');
  }

  function fieldWrap(name) {
    var el = fieldEl(name);
    return el ? el.closest('.field') : null;
  }

  function errorEl(name) {
    return form.querySelector('[data-error-for="' + name + '"]');
  }

  function setError(name, message) {
    if (name === 'consent') {
      var err = errorEl('consent');
      if (err) err.textContent = message || '';
      if (consentWrap) consentWrap.classList.toggle('has-error', !!message);
      return;
    }
    var wrap = fieldWrap(name);
    var node = errorEl(name);
    if (!wrap || !node) return;
    wrap.classList.toggle('has-error', !!message);
    node.textContent = message || '';
  }

  function clearErrors() {
    ['name', 'phone', 'type', 'message', 'consent'].forEach(function (n) {
      setError(n, '');
    });
    hideFormError();
  }

  function showFormError(text) {
    if (!formError) return;
    formError.textContent = text;
    formError.hidden = !text;
  }

  function hideFormError() {
    if (!formError) return;
    formError.textContent = '';
    formError.hidden = true;
  }

  /* ====== МАСКА ТЕЛЕФОНА =========================================== */

  var COUNTRY_CODES = {
    '7': { name: 'Россия/Казахстан', maxLen: 10 },
    '380': { name: 'Украина', maxLen: 9 },
    '375': { name: 'Беларусь', maxLen: 9 },
    '998': { name: 'Узбекистан', maxLen: 9 },
    '374': { name: 'Армения', maxLen: 8 },
    '995': { name: 'Грузия', maxLen: 9 },
    '994': { name: 'Азербайджан', maxLen: 9 },
    '373': { name: 'Молдова', maxLen: 8 },
    '992': { name: 'Таджикистан', maxLen: 9 },
    '996': { name: 'Кыргызстан', maxLen: 9 },
    '993': { name: 'Туркменистан', maxLen: 8 },
    '371': { name: 'Латвия', maxLen: 8 },
    '370': { name: 'Литва', maxLen: 8 },
    '372': { name: 'Эстония', maxLen: 8 }
  };

  function detectCountryCode(digits) {
    var codes = Object.keys(COUNTRY_CODES).sort(function (a, b) {
      return b.length - a.length;
    });
    for (var i = 0; i < codes.length; i++) {
      var code = codes[i];
      if (digits.indexOf(code) === 0) {
        var info = COUNTRY_CODES[code];
        return { code: code, maxLen: info.maxLen };
      }
    }
    return null;
  }

  function formatPhone(raw) {
    var digits = String(raw || '').replace(/\D/g, '');
    if (digits.charAt(0) === '8') digits = '7' + digits.slice(1);
    var cc = detectCountryCode(digits);
    if (!cc) {
      if (!digits.length) return '';
      return '+' + digits;
    }
    var ccDigits = digits.slice(0, cc.code.length);
    var rest = digits.slice(cc.code.length);
    var formattedRest;
    if (cc.maxLen === 10) {
      formattedRest =
        rest.slice(0, 3) +
        (rest.length > 3 ? ' ' + rest.slice(3, 6) : '') +
        (rest.length > 6 ? '-' + rest.slice(6, 8) : '') +
        (rest.length > 8 ? '-' + rest.slice(8, 10) : '');
    } else if (cc.maxLen === 9) {
      formattedRest =
        rest.slice(0, 2) +
        (rest.length > 2 ? ' ' + rest.slice(2, 5) : '') +
        (rest.length > 5 ? '-' + rest.slice(5, 7) : '') +
        (rest.length > 7 ? '-' + rest.slice(7, 9) : '');
    } else {
      formattedRest =
        rest.slice(0, 2) +
        (rest.length > 2 ? ' ' + rest.slice(2, 5) : '') +
        (rest.length > 5 ? '-' + rest.slice(5, 8) : '');
    }
    return '+' + ccDigits + ' ' + formattedRest.trim();
  }

  function setupPhoneMask() {
    var phone = fieldEl('phone');
    if (!phone) return;

    phone.addEventListener('input', function () {
      var cursorPos = phone.selectionStart;
      var before = phone.value.slice(0, cursorPos);
      var digitsBefore = before.replace(/\D/g, '').length;
      var formatted = formatPhone(phone.value);
      phone.value = formatted;
      try {
        var newCursor = positionForDigits(formatted, digitsBefore);
        phone.setSelectionRange(newCursor, newCursor);
      } catch (e) {
        /* ignore */
      }
    });

    phone.addEventListener('focus', function () {
      if (!phone.value) {
        phone.value = '+7 ';
        try {
          phone.setSelectionRange(3, 3);
        } catch (e) {
          /* ignore */
        }
      }
    });

    phone.addEventListener('blur', function () {
      if (phone.value.trim() === '+7' || phone.value.trim() === '') phone.value = '';
    });

    phone.addEventListener('keydown', function (e) {
      if (
        e.key === 'Backspace' &&
        phone.value.indexOf('+7 ') === 0 &&
        phone.selectionStart <= 3 &&
        phone.selectionEnd <= 3
      ) {
        e.preventDefault();
        try {
          phone.setSelectionRange(3, 3);
        } catch (err) {
          /* ignore */
        }
      }
    });
  }

  function positionForDigits(str, digitCount) {
    var seen = 0;
    for (var i = 0; i < str.length; i++) {
      if (/\d/.test(str.charAt(i))) {
        seen++;
        if (seen === digitCount) return i + 1;
      }
    }
    return str.length;
  }

  /* ====== ПРОВЕРКА ПОЛЕЙ =========================================== */

  function validateField(name) {
    var el = fieldEl(name);
    if (!el) return true;
    var value = (el.value || '').trim();

    if (name === 'name') {
      if (!value) {
        setError(name, MESSAGES.nameRequired);
        return false;
      }
      if (value.length < 2) {
        setError(name, 'Слишком короткое имя');
        return false;
      }
      setError(name, '');
      return true;
    }

    if (name === 'phone') {
      if (!value) {
        setError(name, MESSAGES.phoneRequired);
        return false;
      }
      var digits = value.replace(/\D/g, '');
      var cc = detectCountryCode(digits);
      if (!cc) {
        setError(name, 'Не удалось распознать код страны');
        return false;
      }
      var local = digits.slice(cc.code.length);
      if (local.length < cc.maxLen) {
        setError(name, 'Введите ' + cc.maxLen + ' цифр номера');
        return false;
      }
      setError(name, '');
      return true;
    }

    if (name === 'type') {
      if (!value) {
        setError(name, MESSAGES.typeRequired);
        return false;
      }
      if (!Object.prototype.hasOwnProperty.call(TYPE_LABEL, value)) {
        setError(name, 'Недопустимое значение');
        return false;
      }
      setError(name, '');
      return true;
    }

    if (name === 'message') {
      if (!value) {
        setError(name, MESSAGES.messageRequired);
        return false;
      }
      if (value.length < 10) {
        setError(name, 'Минимум 10 символов');
        return false;
      }
      setError(name, '');
      return true;
    }

    return true;
  }

  function validateConsent() {
    var ok = !!(consentInput && consentInput.checked);
    setError('consent', ok ? '' : MESSAGES.consentRequired);
    return ok;
  }

  function validateAll() {
    var ok = true;
    var firstInvalid = null;
    ['name', 'phone', 'type', 'message'].forEach(function (name) {
      if (!validateField(name)) {
        ok = false;
        if (!firstInvalid) firstInvalid = fieldEl(name);
      }
    });
    if (!validateConsent()) {
      ok = false;
      if (!firstInvalid) firstInvalid = consentInput;
    }
    if (firstInvalid && typeof firstInvalid.focus === 'function') {
      try {
        firstInvalid.focus({ preventScroll: false });
      } catch (e) {
        firstInvalid.focus();
      }
    }
    return ok;
  }

  /* ====== СЧЁТЧИК ================================================== */

  function updateCounter() {
    if (!messageEl || !counter) return;
    var len = (messageEl.value || '').length;
    counter.textContent = String(len);
    if (counterWrap) counterWrap.classList.toggle('is-near-limit', len >= COUNTER_NEAR_LIMIT);
  }

  /* ====== УВЕДОМЛЕНИЕ (заглушка политики) ========================== */

  function hideToast() {
    if (!toast) return;
    toast.hidden = true;
    if (state.toastTimer) {
      window.clearTimeout(state.toastTimer);
      state.toastTimer = null;
    }
  }

  function showToast(text) {
    if (!toast || !toastText) return;
    toastText.textContent = text;
    toast.hidden = false;
    if (state.toastTimer) window.clearTimeout(state.toastTimer);
    state.toastTimer = window.setTimeout(hideToast, 5000);
  }

  /* ====== ОКНО «СПАСИБО!» ========================================== */

  function openModal() {
    if (typeof modalEl.showModal === 'function') {
      if (!modalEl.open) modalEl.showModal();
    } else {
      modalEl.setAttribute('open', '');
    }
  }

  function closeModal() {
    if (typeof modalEl.close === 'function') {
      if (modalEl.open) modalEl.close();
    } else {
      modalEl.removeAttribute('open');
    }
    resetFormAfterSuccess();
  }

  function setupModal() {
    var closeBtn = document.getElementById('modalCloseBtn');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);
    modalEl.addEventListener('click', function (e) {
      var rect = modalEl.getBoundingClientRect();
      var inside =
        e.clientX >= rect.left &&
        e.clientX <= rect.right &&
        e.clientY >= rect.top &&
        e.clientY <= rect.bottom;
      if (!inside) closeModal();
    });
    modalEl.addEventListener('close', function () {
      // Escape тоже закрывает окно — форма очищается
      resetFormAfterSuccess();
    });
  }

  function resetFormAfterSuccess() {
    if (!form) return;
    form.reset();
    clearErrors();
    updateCounter();
    if (consentWrap) consentWrap.classList.remove('has-error');
    var selectEl = fieldEl('type');
    if (selectEl) selectEl.classList.add('is-placeholder');
    state.formStartedAt = Date.now();
  }

  /* ====== ОТПРАВКА ================================================= */

  function setSubmitting(on) {
    state.submitting = on;
    if (!submitBtn) return;
    submitBtn.disabled = on;
    if (on) {
      submitBtn.setAttribute('aria-busy', 'true');
      if (submitLabel) submitLabel.textContent = 'Отправляем…';
    } else {
      submitBtn.removeAttribute('aria-busy');
      if (submitLabel) submitLabel.textContent = 'Отправить обращение';
    }
  }

  function buildPayload() {
    var type = fieldEl('type').value;
    var honeypot = fieldEl('website');
    return {
      name: fieldEl('name').value.trim(),
      phone: fieldEl('phone').value.trim(),
      type: type,
      typeLabel: TYPE_LABEL[type] || type,
      message: fieldEl('message').value.trim(),
      consent: consentInput ? consentInput.checked === true : false,
      website: honeypot ? honeypot.value : '',
      formStartedAt: state.formStartedAt,
      createdAt: new Date().toISOString(),
      source: {
        url: location.href,
        referrer: document.referrer || '',
        ua: navigator.userAgent,
        lang: navigator.language
      }
    };
  }

  function send(payload) {
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller
      ? window.setTimeout(function () {
          controller.abort();
        }, 15000)
      : null;
    var options = {
      method: 'POST',
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(payload)
    };
    if (controller) options.signal = controller.signal;

    return fetch(ENDPOINT, options)
      .then(function (response) {
        return response.text().then(function (text) {
          var data = null;
          if (text) {
            try {
              data = JSON.parse(text);
            } catch (e) {
              data = null;
            }
          }
          if (!data || typeof data !== 'object') {
            data = {
              ok: false,
              error: response.ok ? 'invalid_response' : 'http_' + response.status,
              message: ''
            };
          }
          return {
            ok: response.ok && data.ok === true,
            status: response.status,
            data: data
          };
        });
      })
      .catch(function (error) {
        return {
          ok: false,
          status: 0,
          networkError: true,
          data: {
            ok: false,
            error: error && error.name === 'AbortError' ? 'timeout' : 'network_error',
            message: ''
          }
        };
      })
      .then(function (result) {
        if (timer) window.clearTimeout(timer);
        return result;
      });
  }

  function applyServerFieldErrors(details) {
    var applied = false;
    if (!details || typeof details !== 'object') return applied;
    ['name', 'phone', 'type', 'message'].forEach(function (name) {
      if (details[name]) {
        setError(name, String(details[name]));
        applied = true;
      }
    });
    if (details.consent) {
      setError('consent', String(details.consent));
      applied = true;
    }
    return applied;
  }

  function onSubmit(e) {
    e.preventDefault();
    if (state.submitting) return;
    clearErrors();
    if (!validateAll()) return;

    var payload = buildPayload();
    setSubmitting(true);

    send(payload).then(function (result) {
      var data = result.data || {};

      if (result.ok) {
        setSubmitting(false);
        openModal();
        return;
      }

      setSubmitting(false);

      // 400 с ошибками по полям — показываем под полями
      if (result.status === 400 && data.details && applyServerFieldErrors(data.details)) {
        var first = form.querySelector('.field.has-error .control');
        if (first && typeof first.focus === 'function') first.focus();
        return;
      }

      // 429 — лимит частоты: показываем понятный текст сервера
      if (result.status === 429) {
        showFormError(data.message || 'Слишком много обращений за короткое время. Попробуйте позже.');
        return;
      }

      // 400 прочее (спам, Turnstile, некорректный запрос) — текст сервера
      if (result.status === 400) {
        showFormError(data.message || SEND_ERROR_TEXT);
        return;
      }

      // Сеть, таймаут, 5xx — строка ошибки из макета
      showFormError(SEND_ERROR_TEXT);
    });
  }

  /* ====== СОБЫТИЯ ================================================== */

  ['name', 'phone', 'type', 'message'].forEach(function (name) {
    var el = fieldEl(name);
    if (!el) return;
    el.addEventListener('blur', function () {
      if ((el.value || '').trim()) validateField(name);
    });
    el.addEventListener('input', function () {
      setError(name, '');
      hideFormError();
    });
    el.addEventListener('change', function () {
      setError(name, '');
      hideFormError();
    });
  });

  if (consentInput) {
    consentInput.addEventListener('change', function () {
      if (consentInput.checked) setError('consent', '');
    });
  }

  if (messageEl) messageEl.addEventListener('input', updateCounter);

  if (form) form.addEventListener('submit', onSubmit);

  if (backLink) backLink.setAttribute('href', SITE_URL);

  if (privacyLink) {
    privacyLink.addEventListener('click', function (e) {
      e.preventDefault();
      showToast(MESSAGES.privacySoon);
    });
  }

  if (toastClose) toastClose.addEventListener('click', hideToast);

  /* ====== СТАРТ ==================================================== */

  setupPhoneMask();
  setupModal();
  updateCounter();
  state.formStartedAt = Date.now();
  if (consentWrap) consentWrap.classList.remove('has-error');
})();

/* Hà Giang Booking v3.0 (Package 02A.1 + Web Demo) — Live Sandbox HTTP API Bridge
 * Connects landing_page_ha_giang_booking.html & mobile_screens_vi_en.html directly to /api/v1/*
 * backed by PostgreSQL 16 when served by src/http/app.mjs, while preserving 100% offline / file:// fallback.
 * Propagates PII-free X-Correlation-Id and persistent Idempotency-Key across network faults.
 */
(function (global) {
  'use strict';

  var SESS_GUEST_KEY = 'hgb_02a1_guest_session_id';
  var SESS_CORR_KEY = 'hgb_02a1_correlation_id';
  var SESS_PENDING_INSTANT_KEY = 'hgb_02a1_pending_instant_idem_key';
  var SESS_LIVE_REQ_CTX = 'hgb_02a1_live_request_ctx';
  var LOCAL_TOKEN_VAULT_KEY = 'hgb_02a1_guest_token_vault';

  var apiAvailable = false;
  var nextFaultMode = null; // 'before_commit' | 'drop_after_commit' | null
  var wireLog = [];
  var liveCatalogCache = {};
  var inflightCatalogKey = null;

  function makeUuid() {
    if (global.HGBStore && global.HGBStore.makeUuidV4) {
      return global.HGBStore.makeUuidV4();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = (Math.random() * 16) | 0;
      var v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }

  function formatDmyList(dates) {
    if (!Array.isArray(dates) || dates.length === 0) return '';
    return dates.map(function (d) {
      return global.HGBStore && global.HGBStore.formatDmy ? global.HGBStore.formatDmy(d) : d;
    }).join(', ');
  }

  function getGuestSessionId() {
    try {
      var v = sessionStorage.getItem(SESS_GUEST_KEY);
      if (!v) {
        v = makeUuid();
        sessionStorage.setItem(SESS_GUEST_KEY, v);
      }
      return v;
    } catch (_) {
      return makeUuid();
    }
  }

  function getCorrelationId() {
    try {
      var params = new URLSearchParams(location.search || '');
      var fromUrl = params.get('corr');
      if (fromUrl && /^[A-Za-z0-9_.:-]{4,80}$/.test(fromUrl)) {
        sessionStorage.setItem(SESS_CORR_KEY, fromUrl);
        return fromUrl;
      }
      var v = sessionStorage.getItem(SESS_CORR_KEY);
      if (!v) {
        v = 'corr-' + makeUuid();
        sessionStorage.setItem(SESS_CORR_KEY, v);
      }
      return v;
    } catch (_) {
      return 'corr-' + makeUuid();
    }
  }

  function saveScopedTokenForCode(code, token) {
    if (!code || !token) return;
    try {
      var raw = localStorage.getItem(LOCAL_TOKEN_VAULT_KEY);
      var map = raw ? JSON.parse(raw) : {};
      map[String(code).toUpperCase()] = token;
      localStorage.setItem(LOCAL_TOKEN_VAULT_KEY, JSON.stringify(map));
    } catch (_) {}
  }

  function getScopedTokenForCode(code) {
    if (!code) return null;
    try {
      var raw = localStorage.getItem(LOCAL_TOKEN_VAULT_KEY);
      var map = raw ? JSON.parse(raw) : {};
      return map[String(code).toUpperCase()] || null;
    } catch (_) {
      return null;
    }
  }

  function clearTokenVault() {
    try {
      localStorage.removeItem(LOCAL_TOKEN_VAULT_KEY);
    } catch (_) {}
  }

  function loadPendingInstantBundle() {
    try {
      var raw = sessionStorage.getItem(SESS_PENDING_INSTANT_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  function savePendingInstantBundle(bundle) {
    try {
      if (!bundle) sessionStorage.removeItem(SESS_PENDING_INSTANT_KEY);
      else sessionStorage.setItem(SESS_PENDING_INSTANT_KEY, JSON.stringify(bundle));
    } catch (_) {}
  }

  function clearPendingInstantKey() {
    savePendingInstantBundle(null);
  }

  function saveLiveReqCtx(ctx) {
    try {
      if (!ctx) sessionStorage.removeItem(SESS_LIVE_REQ_CTX);
      else sessionStorage.setItem(SESS_LIVE_REQ_CTX, JSON.stringify(ctx));
    } catch (_) {}
  }

  function loadLiveReqCtx() {
    try {
      var raw = sessionStorage.getItem(SESS_LIVE_REQ_CTX);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  var readyPromise = (function detectApi() {
    if (location.protocol !== 'http:' && location.protocol !== 'https:') {
      apiAvailable = false;
      return Promise.resolve(false);
    }
    var params = new URLSearchParams(location.search || '');
    if (params.get('api') === '0') {
      apiAvailable = false;
      return Promise.resolve(false);
    }
    if (navigator.onLine === false) {
      apiAvailable = false;
      return Promise.resolve(false);
    }
    return fetch('/api/v1/health', {
      method: 'GET',
      headers: { 'Accept': 'application/json', 'X-Correlation-Id': getCorrelationId() }
    })
      .then(function (r) {
        if (!r.ok) return false;
        return r.json().then(function (j) {
          apiAvailable = Boolean(j && j.ok);
          return apiAvailable;
        });
      })
      .catch(function () {
        apiAvailable = false;
        return false;
      });
  })();

  async function apiFetch(method, url, opts) {
    var corrId = getCorrelationId();
    var headers = Object.assign(
      {
        'Accept': 'application/json',
        'X-Correlation-Id': corrId,
        'X-Guest-Session-Id': getGuestSessionId()
      },
      (opts && opts.headers) || {}
    );

    var faultApplied = null;
    if (opts && opts.allowFaultInjection && nextFaultMode) {
      faultApplied = nextFaultMode;
      nextFaultMode = null;
      if (faultApplied === 'before_commit') {
        headers['X-Test-Fault-Before-Commit'] = '1';
      } else if (faultApplied === 'drop_after_commit') {
        headers['X-Test-Drop-Response-After-Commit'] = '1';
      }
    }

    var fetchOpts = { method: method, headers: headers };
    if (opts && opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(opts.body);
    }

    try {
      var resp = await fetch(url, fetchOpts);
      var json = await resp.json();
      wireLog.push({
        ts: new Date().toISOString(),
        method: method,
        url: url,
        correlation_id: corrId,
        idempotency_key: headers['Idempotency-Key'] || null,
        fault_injected: faultApplied,
        status: resp.status,
        replayed: resp.headers.get('x-idempotent-replay') === 'true',
        booking_code: json && json.booking_code ? json.booking_code : null,
        request_code: json && json.request_code ? json.request_code : null,
        error_code: json && json.error ? json.error.code : null
      });
      return { ok: resp.ok, status: resp.status, headers: resp.headers, data: json };
    } catch (netErr) {
      wireLog.push({
        ts: new Date().toISOString(),
        method: method,
        url: url,
        correlation_id: corrId,
        idempotency_key: headers['Idempotency-Key'] || null,
        fault_injected: faultApplied,
        status: 0,
        network_error: String(netErr && netErr.message ? netErr.message : netErr)
      });
      throw netErr;
    }
  }

  function catalogCacheKey(state) {
    return [
      state.cluster || 'all',
      state.checkIn,
      state.checkOut,
      state.partyKey,
      state.simClock || '2026-12-18T14:45',
      String(Boolean(state.shiftActive))
    ].join('|');
  }

  function mapClusterToDest(clusterVal) {
    if (clusterVal === 'ha-giang') return 'ha-giang-city';
    if (clusterVal === 'dong-van') return 'dong-van';
    if (clusterVal === 'alias-pavi') return 'pa vi';
    return 'all';
  }

  async function refreshLiveCatalog(state, onUpdated) {
    if (!apiAvailable || navigator.onLine === false) return null;
    var key = catalogCacheKey(state);
    if (inflightCatalogKey === key) return liveCatalogCache[key] || null;
    inflightCatalogKey = key;
    try {
      var party = (global.HGBStore && global.HGBStore.PARTY_PRESETS[state.partyKey]) || { adults: 2, childrenAges: [7] };
      var q = new URLSearchParams({
        destination: mapClusterToDest(state.cluster),
        check_in: state.checkIn,
        check_out: state.checkOut,
        adults: String(party.adults),
        children_ages: (party.childrenAges || []).join(','),
        locale: state.lang || 'vi'
      });
      var res = await apiFetch('GET', '/api/v1/stays?' + q.toString(), {
        headers: {
          'Accept-Language': state.lang || 'vi',
          'X-Test-Clock-Ict': state.simClock || '2026-12-18T14:45',
          'X-Test-Shift-Active': String(Boolean(state.shiftActive))
        }
      });
      var snap = {
        fetchedAt: new Date().toISOString(),
        ok: res.ok,
        status: res.status,
        payload: res.data
      };
      liveCatalogCache[key] = snap;
      if (typeof onUpdated === 'function') onUpdated(snap);
      return snap;
    } catch (_) {
      return null;
    } finally {
      if (inflightCatalogKey === key) inflightCatalogKey = null;
    }
  }

  function getCachedLiveCatalog(state) {
    return liveCatalogCache[catalogCacheKey(state)] || null;
  }

  function enrichUnavailableMessage(errObj, fallbackVi, fallbackEn) {
    var datesText = formatDmyList(errObj && errObj.unavailable_dates);
    var baseVi = (errObj && errObj.message_vi) || fallbackVi;
    var baseEn = (errObj && errObj.message_en) || fallbackEn;
    if (datesText) {
      baseVi += ' (Đêm đã hết phòng phân bổ: ' + datesText + ')';
      baseEn += ' (Sold-out night(s): ' + datesText + ')';
    }
    return { vi: baseVi, en: baseEn };
  }

  async function bookInstantHotelLive(state, uiState, renderAll) {
    var party = global.HGBStore.PARTY_PRESETS[state.partyKey] || global.HGBStore.PARTY_PRESETS['2a1c7'];
    var planCode = state.selectedHgRate === 'BB' ? 'BB' : 'RO';
    var corrId = getCorrelationId();
    var pendingBundle = loadPendingInstantBundle();
    var idemKey;
    var postBody;
    var nightsCount;

    try {
      if (
        pendingBundle &&
        pendingBundle.idemKey &&
        pendingBundle.postBody &&
        pendingBundle.postBody.rate_plan_code === planCode &&
        pendingBundle.postBody.check_in_date === state.checkIn &&
        pendingBundle.postBody.check_out_date === state.checkOut
      ) {
        idemKey = pendingBundle.idemKey;
        postBody = pendingBundle.postBody;
        nightsCount = pendingBundle.nightsCount || 2;
      } else {
        var q = new URLSearchParams({
          destination: 'ha-giang-city',
          room_type_code: 'RM-HG01-DLX',
          check_in: state.checkIn,
          check_out: state.checkOut,
          adults: String(party.adults),
          children_ages: party.childrenAges.join(','),
          locale: state.lang
        });
        var staysRes = await apiFetch('GET', '/api/v1/stays?' + q.toString(), {
          headers: {
            'Accept-Language': state.lang,
            'X-Test-Clock-Ict': state.simClock
          }
        });

        if (!staysRes.ok) {
          clearPendingInstantKey();
          var sErr = (staysRes.data && staysRes.data.error) || {};
          var enrichedS = enrichUnavailableMessage(
            sErr,
            'Không thể đặt phòng cho tham số hiện tại.',
            'Cannot book with current parameters.'
          );
          uiState.bannerAlert = {
            kind: 'danger',
            code: staysRes.status + ' ' + (sErr.code || 'SEARCH_REJECTED'),
            msg_vi: enrichedS.vi,
            msg_en: enrichedS.en,
            showDateSwitch: sErr.code === 'INVENTORY_UNAVAILABLE'
          };
          await refreshLiveCatalog(state);
          renderAll();
          return;
        }

        var stayCard = staysRes.data.stays[0];
        var planInfo = stayCard.rate_plans.find(function (p) { return p.rate_plan_code === planCode; });
        idemKey = makeUuid();
        nightsCount = staysRes.data.nights;
        postBody = {
          room_type_code: 'RM-HG01-DLX',
          rate_plan_code: planCode,
          check_in_date: state.checkIn,
          check_out_date: state.checkOut,
          adults: party.adults,
          children_ages: party.childrenAges,
          expected_pricing_fingerprint: planInfo ? planInfo.pricing_fingerprint : null,
          guest_name: 'Khach Trinh Duyet Sandbox',
          guest_email: 'ui.hg.guest@sandbox.local',
          guest_phone: '0917000111',
          locale: state.lang
        };
        savePendingInstantBundle({ idemKey: idemKey, postBody: postBody, nightsCount: nightsCount });
      }

      var bookRes = await apiFetch('POST', '/api/v1/bookings/instant', {
        allowFaultInjection: true,
        headers: {
          'Idempotency-Key': idemKey,
          'Accept-Language': state.lang,
          'X-Test-Clock-Ict': state.simClock
        },
        body: postBody
      });

      if (!bookRes.ok) {
        if (bookRes.status >= 500) {
          state.activeTransaction = null;
          global.HGBStore.saveState(state);
          uiState.bannerAlert = {
            kind: 'danger',
            code: bookRes.status + ' ' + ((bookRes.data.error && bookRes.data.error.code) || 'API_INTERRUPTED'),
            msg_vi: 'CHƯA XÁC NHẬN — Gián đoạn kết nối trước khi ghi nhận đơn. Chưa giữ phòng và chưa cấp Phiếu đến nơi. Bạn có thể bấm Gửi lại an toàn với cùng khóa chống lặp.',
            msg_en: 'NOT CONFIRMED — API interrupted before booking commit. No room held and no Arrival Pass issued. Retry safely with the same Idempotency-Key.',
            showRetrySameKey: true,
            pendingIdempotencyKey: idemKey
          };
          renderAll();
          return;
        }
        clearPendingInstantKey();
        var bErr = (bookRes.data && bookRes.data.error) || {};
        var enrichedB = enrichUnavailableMessage(bErr, 'Đặt phòng bị từ chối.', 'Booking rejected.');
        uiState.bannerAlert = {
          kind: 'danger',
          code: bookRes.status + ' ' + (bErr.code || 'BOOKING_REJECTED'),
          msg_vi: enrichedB.vi,
          msg_en: enrichedB.en,
          showDateSwitch: bErr.code === 'INVENTORY_UNAVAILABLE'
        };
        await refreshLiveCatalog(state);
        renderAll();
        return;
      }

      clearPendingInstantKey();
      var bData = bookRes.data;
      var wasReplayed = bookRes.headers.get('x-idempotent-replay') === 'true';
      saveScopedTokenForCode(bData.booking_code, bData.scoped_token);
      if (bData.request_code) saveScopedTokenForCode(bData.request_code, bData.scoped_token);

      var passRes = await apiFetch('GET', '/api/v1/bookings/' + encodeURIComponent(bData.booking_code) + '/arrival-pass', {
        headers: {
          'X-Guest-Token': bData.scoped_token,
          'Accept-Language': state.lang
        }
      });
      var passData = passRes.ok ? passRes.data : null;

      state.activeTransaction = {
        txType: 'BOOKING',
        status: 'CONFIRMED',
        apiBacked: true,
        correlationId: corrId,
        idempotencyKey: idemKey,
        replayedAfterDrop: wasReplayed,
        bookingCode: passData ? passData.booking_code : bData.booking_code,
        requestCode: passData ? passData.request_code : bData.request_code,
        propertyCode: 'MOCK-HG-01',
        ratePlanCode: planCode,
        quoteVersion: passData ? passData.quote_version : bData.quote_version,
        amendmentRevision: passData ? passData.amendment_revision : bData.amendment_revision,
        checkIn: bData.check_in_date,
        checkOut: bData.check_out_date,
        nights: nightsCount,
        partyKey: state.partyKey,
        guestEmailHint: 'ui.hg.guest@sandbox.local',
        mandatoryTotalVnd: passData ? passData.payment_summary.mandatory_total_vnd : bData.mandatory_total_vnd,
        savedAtIct: state.simClock.replace('T', ' ') + ' ICT',
        validUntilIct: passData ? passData.valid_until_ict : (global.HGBStore.formatDmy(global.HGBStore.addDaysYmd(state.checkOut, 2)) + ' 12:00 ICT')
      };
      uiState.staleRevisionSimulated = false;
      uiState.bannerAlert = null;
      global.HGBStore.saveState(state);
      await refreshLiveCatalog(state);
      uiState.screen = 2;
      renderAll();
    } catch (netErr) {
      state.activeTransaction = null;
      global.HGBStore.saveState(state);
      uiState.bannerAlert = {
        kind: 'danger',
        code: 'NETWORK_RESPONSE_LOST · NOT_CONFIRMED_ON_CLIENT',
        msg_vi: 'CHƯA XÁC NHẬN TRÊN THIẾT BỊ — Mất kết nối khi chờ phản hồi từ máy chủ. Bấm “Gửi lại cùng khóa chống lặp” để khôi phục đơn đã ghi (nếu máy chủ đã commit) mà không tạo đơn trùng.',
        msg_en: 'NOT CONFIRMED ON DEVICE — Connection dropped while awaiting server response. Tap “Retry with same Idempotency-Key” to safely recover your booking without duplicate creation.',
        showRetrySameKey: true,
        pendingIdempotencyKey: idemKey
      };
      renderAll();
    }
  }

  async function submitManualRequestLive(state, uiState, renderAll) {
    var party = global.HGBStore.PARTY_PRESETS[state.partyKey] || global.HGBStore.PARTY_PRESETS['2a'];
    var idemKey = makeUuid();
    var corrId = getCorrelationId();

    try {
      var reqRes = await apiFetch('POST', '/api/v1/requests', {
        allowFaultInjection: true,
        headers: {
          'Idempotency-Key': idemKey,
          'Accept-Language': state.lang,
          'X-Test-Clock-Ict': state.simClock,
          'X-Test-Shift-Active': String(Boolean(state.shiftActive))
        },
        body: {
          room_type_code: 'RM-DV02-FAM',
          rate_plan_code: 'STD',
          check_in_date: state.checkIn,
          check_out_date: state.checkOut,
          adults: party.adults,
          children_ages: party.childrenAges,
          guest_name: 'Khach Homestay Dong Van',
          guest_email: 'ui.dv.guest@sandbox.local',
          guest_phone: '0988000333',
          locale: state.lang
        }
      });

      if (!reqRes.ok) {
        var rErr = (reqRes.data && reqRes.data.error) || {};
        uiState.bannerAlert = {
          kind: 'danger',
          code: reqRes.status + ' ' + (rErr.code || 'REQUEST_REJECTED'),
          msg_vi: rErr.message_vi || 'Chưa thể gửi yêu cầu.',
          msg_en: rErr.message_en || 'Request rejected.'
        };
        renderAll();
        return;
      }

      var rData = reqRes.data;
      saveScopedTokenForCode(rData.request_code, rData.scoped_token);

      await apiFetch('GET', '/api/v1/bookings/' + encodeURIComponent(rData.request_code) + '/arrival-pass', {
        headers: { 'X-Guest-Token': rData.scoped_token }
      });

      saveLiveReqCtx({
        requestId: rData.request_id,
        requestCode: rData.request_code,
        scopedToken: rData.scoped_token,
        quoteV1Id: null,
        quoteV2Id: null,
        quoteV1Total: null,
        quoteV2Total: null,
        pendingAcceptIdemKey: null
      });

      var dIn = new Date(state.checkIn + 'T00:00:00Z');
      var dOut = new Date(state.checkOut + 'T00:00:00Z');
      var nights = Math.max(1, Math.round((dOut - dIn) / 86400000));

      state.dvQuoteStage = 'none';
      state.activeTransaction = {
        txType: 'REQUEST',
        status: 'AWAITING_HOST',
        apiBacked: true,
        correlationId: corrId,
        bookingCode: null,
        requestId: rData.request_id,
        requestCode: rData.request_code,
        propertyCode: 'MOCK-DV-02',
        ratePlanCode: 'STD',
        quoteVersion: null,
        amendmentRevision: 0,
        checkIn: rData.check_in_date,
        checkOut: rData.check_out_date,
        nights: nights,
        partyKey: state.partyKey,
        guestEmailHint: 'ui.dv.guest@sandbox.local',
        estimatedMandatoryVnd: rData.reference_mandatory_total_vnd,
        slaDeadline_vi: rData.sla_label_vi,
        slaDeadline_en: rData.sla_label_en,
        createdAtIct: state.simClock.replace('T', ' ') + ' ICT',
        idempotencyKey: idemKey
      };
      uiState.bannerAlert = null;
      global.HGBStore.saveState(state);
      uiState.screen = 2;
      renderAll();
    } catch (_) {
      uiState.bannerAlert = {
        kind: 'danger',
        code: 'NETWORK_INTERRUPTED · REQUEST_NOT_CONFIRMED',
        msg_vi: 'CHƯA GỬI ĐƯỢC YÊU CẦU — Mất kết nối tới máy chủ API.',
        msg_en: 'REQUEST NOT SENT — Connection to API server failed.'
      };
      renderAll();
    }
  }

  async function syncQuotesForActiveRequest(state, uiState, renderAll, opts) {
    var ctx = loadLiveReqCtx();
    if ((!ctx || !ctx.requestId || !ctx.scopedToken) && state.activeTransaction && state.activeTransaction.requestCode) {
      var savedTok = getScopedTokenForCode(state.activeTransaction.requestCode);
      if (savedTok && state.activeTransaction.requestId) {
        ctx = {
          requestId: state.activeTransaction.requestId,
          requestCode: state.activeTransaction.requestCode,
          scopedToken: savedTok
        };
        saveLiveReqCtx(ctx);
      }
    }
    if (!ctx || !ctx.requestId || !ctx.scopedToken) return null;

    var res = await apiFetch('GET', '/api/v1/requests/' + encodeURIComponent(ctx.requestId), {
      headers: { 'X-Guest-Token': ctx.scopedToken, 'Accept-Language': state.lang }
    });
    if (!res.ok) return null;

    var quotes = res.data.quotes || [];
    var q1 = quotes.find(function (q) { return q.version === 1; });
    var q2 = quotes.find(function (q) { return q.version === 2; });
    ctx.requestCode = res.data.request_code || ctx.requestCode;
    ctx.quoteV1Id = q1 ? q1.quote_id : null;
    ctx.quoteV2Id = q2 ? q2.quote_id : null;
    ctx.quoteV1Total = q1 ? Number(q1.mandatory_total_vnd) : null;
    ctx.quoteV2Total = q2 ? Number(q2.mandatory_total_vnd) : null;
    saveLiveReqCtx(ctx);

    if (q2) {
      state.dvQuoteStage = 'v2_issued';
      uiState.bannerAlert = null;
      global.HGBStore.saveState(state);
      uiState.screen = 1;
      renderAll();
    } else if (q1) {
      state.dvQuoteStage = 'v1_issued';
      uiState.bannerAlert = null;
      global.HGBStore.saveState(state);
      uiState.screen = 1;
      renderAll();
    } else if (opts && opts.notifyIfEmpty) {
      uiState.bannerAlert = {
        kind: 'info',
        code: 'AWAITING_HOST_QUOTE · ' + (ctx.requestCode || ''),
        msg_vi: 'Chủ nhà chưa phát hành báo giá cho ' + (ctx.requestCode || '') + '. Hãy mở Cổng Chủ nhà Đồng Văn (/host_demo_portal.html) ở tab riêng để phát hành Quote v1 rồi Quote v2.',
        msg_en: 'No host quote issued yet for ' + (ctx.requestCode || '') + '. Open the Dong Van Host Portal (/host_demo_portal.html) in a separate session to issue Quote v1 and Quote v2.'
      };
      renderAll();
    }
    return res.data;
  }

  async function clickQuoteVersionLive(targetVersion, state, uiState, renderAll) {
    var ctx = loadLiveReqCtx();
    if (!ctx || !ctx.scopedToken) return;
    if ((targetVersion === 1 && !ctx.quoteV1Id) || (targetVersion === 2 && !ctx.quoteV2Id)) {
      await syncQuotesForActiveRequest(state, uiState, renderAll);
      ctx = loadLiveReqCtx();
    }
    var targetQuoteId = targetVersion === 1 ? ctx.quoteV1Id : ctx.quoteV2Id;
    if (!targetQuoteId) return;

    var idemKey = targetVersion === 2 && ctx.pendingAcceptIdemKey ? ctx.pendingAcceptIdemKey : makeUuid();
    if (targetVersion === 2) {
      ctx.pendingAcceptIdemKey = idemKey;
      saveLiveReqCtx(ctx);
    }

    try {
      var accRes = await apiFetch('POST', '/api/v1/quotes/' + encodeURIComponent(targetQuoteId) + '/accept', {
        allowFaultInjection: true,
        headers: {
          'X-Guest-Token': ctx.scopedToken,
          'Idempotency-Key': idemKey,
          'Accept-Language': state.lang
        },
        body: {}
      });

      if (!accRes.ok) {
        var aErr = (accRes.data && accRes.data.error) || {};
        uiState.bannerAlert = {
          kind: 'danger',
          code: accRes.status + ' ' + (aErr.code || 'QUOTE_ACCEPT_REJECTED'),
          msg_vi: aErr.message_vi || 'Không thể chấp thuận báo giá này.',
          msg_en: aErr.message_en || 'Could not accept this quote.'
        };
        renderAll();
        var al = document.getElementById('live-alert-banner');
        if (al) al.focus();
        return;
      }

      ctx.pendingAcceptIdemKey = null;
      saveLiveReqCtx(ctx);

      var bData = accRes.data;
      saveScopedTokenForCode(bData.booking_code, ctx.scopedToken);

      var passRes = await apiFetch('GET', '/api/v1/bookings/' + encodeURIComponent(bData.booking_code) + '/arrival-pass', {
        headers: {
          'X-Guest-Token': ctx.scopedToken,
          'Accept-Language': state.lang
        }
      });
      var passData = passRes.ok ? passRes.data : null;

      state.checkIn = bData.check_in_date;
      state.checkOut = bData.check_out_date;
      state.partyKey = targetVersion === 2 ? '2a1c7' : '2a';
      state.dvQuoteStage = 'none';
      state.activeTransaction = {
        txType: 'BOOKING',
        status: 'CONFIRMED',
        apiBacked: true,
        correlationId: getCorrelationId(),
        idempotencyKey: idemKey,
        replayedAfterDrop: accRes.headers.get('x-idempotent-replay') === 'true',
        bookingCode: passData ? passData.booking_code : bData.booking_code,
        requestCode: passData ? passData.request_code : bData.request_code,
        propertyCode: 'MOCK-DV-02',
        ratePlanCode: targetVersion === 2 ? 'QUOTE_V2' : 'STD',
        quoteVersion: passData ? passData.quote_version : bData.quote_version,
        amendmentRevision: passData ? passData.amendment_revision : bData.amendment_revision,
        checkIn: bData.check_in_date,
        checkOut: bData.check_out_date,
        nights: 2,
        partyKey: targetVersion === 2 ? '2a1c7' : '2a',
        guestEmailHint: 'ui.dv.guest@sandbox.local',
        mandatoryTotalVnd: passData ? passData.payment_summary.mandatory_total_vnd : bData.mandatory_total_vnd,
        savedAtIct: state.simClock.replace('T', ' ') + ' ICT',
        validUntilIct: passData ? passData.valid_until_ict : '2026-12-22T12:00:00+07:00'
      };
      uiState.staleRevisionSimulated = false;
      uiState.bannerAlert = null;
      var scEl = document.getElementById('sim-scenario');
      if (scEl) scEl.value = 'normal';
      global.HGBStore.saveState(state);
      uiState.screen = 2;
      renderAll();
    } catch (_) {
      uiState.bannerAlert = {
        kind: 'danger',
        code: 'NETWORK_RESPONSE_LOST · QUOTE_NOT_CONFIRMED_ON_CLIENT',
        msg_vi: 'CHƯA XÁC NHẬN TRÊN THIẾT BỊ — Mất phản hồi khi duyệt báo giá. Bấm đồng ý lại để khôi phục an toàn với cùng khóa chống lặp.',
        msg_en: 'NOT CONFIRMED ON DEVICE — Lost response while accepting quote. Tap Accept again to safely recover with the same Idempotency-Key.'
      };
      renderAll();
    }
  }

  async function lookupTransactionByCodeLive(rawCode, contactVerifier, state, uiState, renderAll) {
    var cleanCode = String(rawCode || '').trim().toUpperCase();
    if (!cleanCode) return false;
    var cachedToken = getScopedTokenForCode(cleanCode);
    var defaultVerifier = contactVerifier
      ? String(contactVerifier).trim()
      : (cleanCode.indexOf('-DV') !== -1 ? 'ui.dv.guest@sandbox.local' : 'ui.hg.guest@sandbox.local');

    try {
      var headers = { 'Accept-Language': state.lang || 'vi' };
      if (cachedToken) headers['X-Guest-Token'] = cachedToken;

      var res = await apiFetch('POST', '/api/v1/bookings/lookup', {
        headers: headers,
        body: {
          code: cleanCode,
          contact_verifier: defaultVerifier
        }
      });

      if (!res.ok) {
        var lErr = (res.data && res.data.error) || {};
        uiState.bannerAlert = {
          kind: 'danger',
          code: res.status + ' ' + (lErr.code || 'LOOKUP_FAILED'),
          msg_vi: lErr.message_vi || 'Không mở được mã đơn này.',
          msg_en: lErr.message_en || 'Could not reopen this code.'
        };
        renderAll();
        return false;
      }

      var out = res.data;
      if (out.tx_kind === 'BOOKING' && out.arrival_pass) {
        var p = out.arrival_pass;
        saveScopedTokenForCode(p.booking_code, out.scoped_token);
        if (p.request_code) saveScopedTokenForCode(p.request_code, out.scoped_token);

        var cIn = p.check_in_date || (p.stay && p.stay.check_in_date);
        var cOut = p.check_out_date || (p.stay && p.stay.check_out_date);
        var dIn = new Date(cIn + 'T00:00:00Z');
        var dOut = new Date(cOut + 'T00:00:00Z');
        var nights = Math.max(1, Math.round((dOut - dIn) / 86400000));
        var rpCode = p.quote_version === 2
          ? 'QUOTE_V2'
          : ((p.rate_plan && p.rate_plan.code) || 'BB');

        state.dvQuoteStage = 'none';
        state.activeTransaction = {
          txType: 'BOOKING',
          status: 'CONFIRMED',
          apiBacked: true,
          correlationId: getCorrelationId(),
          bookingCode: p.booking_code,
          requestCode: p.request_code,
          propertyCode: out.property_code,
          ratePlanCode: rpCode,
          quoteVersion: p.quote_version,
          amendmentRevision: p.amendment_revision,
          checkIn: cIn,
          checkOut: cOut,
          nights: nights,
          partyKey: state.partyKey,
          mandatoryTotalVnd: p.payment_summary.mandatory_total_vnd,
          savedAtIct: state.simClock.replace('T', ' ') + ' ICT',
          validUntilIct: p.valid_until_ict
        };
        uiState.bannerAlert = null;
        global.HGBStore.saveState(state);
        uiState.screen = 2;
        renderAll();
        return true;
      }

      if (out.tx_kind === 'REQUEST' && out.request_details) {
        var rd = out.request_details;
        saveScopedTokenForCode(rd.request_code, out.scoped_token);
        saveLiveReqCtx({
          requestId: rd.request_id,
          requestCode: rd.request_code,
          scopedToken: out.scoped_token,
          quoteV1Id: null,
          quoteV2Id: null,
          pendingAcceptIdemKey: null
        });

        var rIn = new Date(rd.check_in_date + 'T00:00:00Z');
        var rOut = new Date(rd.check_out_date + 'T00:00:00Z');
        var rNights = Math.max(1, Math.round((rOut - rIn) / 86400000));

        state.activeTransaction = {
          txType: 'REQUEST',
          status: 'AWAITING_HOST',
          apiBacked: true,
          correlationId: getCorrelationId(),
          bookingCode: null,
          requestId: rd.request_id,
          requestCode: rd.request_code,
          propertyCode: out.property_code || 'MOCK-DV-02',
          ratePlanCode: 'STD',
          quoteVersion: null,
          amendmentRevision: 0,
          checkIn: rd.check_in_date,
          checkOut: rd.check_out_date,
          nights: rNights,
          partyKey: state.partyKey,
          estimatedMandatoryVnd: 1800000,
          slaDeadline_vi: 'Theo ca trực 07:00–22:00 ICT',
          slaDeadline_en: 'Within 07:00–22:00 ICT desk shift',
          createdAtIct: state.simClock.replace('T', ' ') + ' ICT'
        };
        global.HGBStore.saveState(state);
        uiState.screen = 2;
        await syncQuotesForActiveRequest(state, uiState, renderAll);
        renderAll();
        return true;
      }

      return false;
    } catch (_) {
      uiState.bannerAlert = {
        kind: 'danger',
        code: 'LOOKUP_NETWORK_OFFLINE',
        msg_vi: 'Không thể tra cứu mã đơn mới từ máy chủ khi đang ngắt mạng.',
        msg_en: 'Cannot look up uncached booking codes while offline.'
      };
      renderAll();
      return false;
    }
  }

  function clearLiveSessionPass() {
    clearPendingInstantKey();
    saveLiveReqCtx(null);
    clearTokenVault();
  }

  global.HGBLiveApi = {
    readyPromise: readyPromise,
    isActive: function () { return apiAvailable; },
    getCorrelationId: getCorrelationId,
    getGuestSessionId: getGuestSessionId,
    getLiveReqCtx: loadLiveReqCtx,
    setNextFaultMode: function (mode) { nextFaultMode = mode; },
    getWireLog: function () { return wireLog.slice(); },
    refreshLiveCatalog: refreshLiveCatalog,
    getCachedLiveCatalog: getCachedLiveCatalog,
    bookInstantHotelLive: bookInstantHotelLive,
    submitManualRequestLive: submitManualRequestLive,
    syncQuotesForActiveRequest: syncQuotesForActiveRequest,
    clickQuoteVersionLive: clickQuoteVersionLive,
    lookupTransactionByCodeLive: lookupTransactionByCodeLive,
    clearLiveSessionPass: clearLiveSessionPass
  };
})(typeof window !== 'undefined' ? window : globalThis);

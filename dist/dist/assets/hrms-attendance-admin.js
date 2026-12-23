/*
 * HRMS Attendance Administration — geofences, shifts and off-site reviews.
 *
 * The Django API for all three has existed for a while but nothing in the React
 * bundle ever called it: there was no way to define an office location, no way
 * to give anyone a shift other than the hard-coded "General Shift", and no way
 * to action an out-of-office check-in. This adds that surface as a sidecar, the
 * same pattern hrms-rbac.js and hrms-onboarding.js use, because the bundle's
 * source is not in this repository.
 *
 * Endpoints used (all already permission-gated server side):
 *   GET/POST         /api/attendance/geofences         + /<id> PUT|DELETE
 *   GET/POST         /api/shifts                       + /<id> PUT|DELETE
 *   GET/POST         /api/shift-assignments            + /<id> DELETE
 *   GET/POST         /api/attendance/location-reviews
 *
 * Mounted from a button on the attendance screens; hidden entirely from users
 * without attendance.edit, which is also what the server enforces.
 */
(function () {
  if (window.__hrmsAttendanceAdmin) return;
  window.__hrmsAttendanceAdmin = true;

  var BTN_ID = 'hrms-att-admin-btn';
  var OVERLAY_ID = 'hrms-att-admin-overlay';
  var state = { tab: 'live_map', editingShiftId: null, fences: [], shifts: [], assignments: [], reviews: [],
                arrangements: [], roster: [], homes: [], mapFeed: { fences: [], employees: [] },
                departurePolicy: { enabled: true, timeout_minutes: 10, warning_seconds: 10, warning_sound: true, recheckin_requires_approval: true },
                mapMode: 'markers', mapFilter: 'all', deptFilter: 'all', basemap: 'auto',
                searchQuery: '', asgSearch: '', asgPage: 1, asgPageSize: 10, busy: false, errors: {},
                editingFenceId: null, editingAssignmentId: null };

  /* ── basemap providers & geocoding ───────────────────────────────────── */
  var BASEMAPS = {
    streets: {
      name: '🗺️ Streets',
      url: (window.__HRMS_CONFIG__ && window.__HRMS_CONFIG__.basemapTileUrl) || 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      attrib: (window.__HRMS_CONFIG__ && window.__HRMS_CONFIG__.basemapAttribution) || '© Esri, HERE, Garmin, USGS, © OpenStreetMap contributors'
    },
    satellite: {
      name: '🛰️ Satellite',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
      attrib: '© Esri, Maxar, Earthstar Geographics'
    },
    dark: {
      name: '🌙 Dark',
      url: (window.__HRMS_CONFIG__ && window.__HRMS_CONFIG__.basemapTileUrl) || 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
      attrib: '© Esri, HERE, Garmin, USGS, © OpenStreetMap contributors'
    },
    topo: {
      name: '🏔️ Topo',
      url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
      attrib: '© Esri, HERE, Garmin, Intermap, USGS'
    }
  };

  function isDarkTheme() {
    var dt = document.documentElement.getAttribute('data-theme') || document.documentElement.getAttribute('data-theme-choice');
    if (dt) return dt === 'dark';
    return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  }

  function getEffectiveTileUrl(bmKey) {
    if (bmKey && BASEMAPS[bmKey]) {
      return BASEMAPS[bmKey].url;
    }
    return BASEMAPS.streets.url;
  }

  function getEffectiveAttrib(bmKey) {
    if (bmKey && BASEMAPS[bmKey]) {
      return BASEMAPS[bmKey].attrib;
    }
    return BASEMAPS.streets.attrib;
  }

  var reverseGeocodeCache = {};
  function fetchReverseGeocode(lat, lng) {
    var key = Number(lat).toFixed(4) + ',' + Number(lng).toFixed(4);
    if (reverseGeocodeCache[key]) return Promise.resolve(reverseGeocodeCache[key]);
    var url = 'https://nominatim.openstreetmap.org/reverse?format=json&lat=' + encodeURIComponent(lat) + '&lon=' + encodeURIComponent(lng) + '&zoom=18&addressdetails=1';
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var addr = (d && d.display_name) || (d && d.name) || (Number(lat).toFixed(5) + ', ' + Number(lng).toFixed(5));
        reverseGeocodeCache[key] = addr;
        return addr;
      })
      .catch(function () {
        return Number(lat).toFixed(5) + ', ' + Number(lng).toFixed(5);
      });
  }

  function fetchForwardGeocode(query) {
    if (!query || !query.trim()) return Promise.resolve(null);
    var url = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(query.trim());
    return fetch(url, { headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (list) {
        if (list && list.length > 0) {
          return {
            lat: parseFloat(list[0].lat),
            lng: parseFloat(list[0].lon),
            name: list[0].display_name
          };
        }
        return null;
      })
      .catch(function () { return null; });
  }

  function calculateLateMinutes(emp) {
    if (!emp.checkIn || emp.checkIn === '—') return 0;
    var shift = state.shifts.find(function (s) { return s.name === emp.shiftName; }) || state.shifts[0] || { startTime: '09:00', graceMinutes: 15 };
    var stStr = shift.startTime || shift.start_time || '09:00';
    var grace = shift.graceMinutes != null ? shift.graceMinutes : (shift.grace_minutes != null ? shift.grace_minutes : 15);
    var checkParts = String(emp.checkIn).replace(/^.*T/, '').split(':');
    var shiftParts = stStr.split(':');
    if (checkParts.length < 2 || shiftParts.length < 2) return 0;
    var checkMins = parseInt(checkParts[0], 10) * 60 + parseInt(checkParts[1], 10);
    var shiftMins = parseInt(shiftParts[0], 10) * 60 + parseInt(shiftParts[1], 10) + grace;
    return Math.max(0, checkMins - shiftMins);
  }

  function getAbsentEmployees() {
    var checkedInEmails = {};
    (state.mapFeed && state.mapFeed.employees || []).forEach(function (e) {
      if (e.email) checkedInEmails[e.email.toLowerCase()] = true;
    });
    var absent = [];
    (state.roster || []).forEach(function (r) {
      if (!checkedInEmails[(r.email || '').toLowerCase()]) {
        absent.push({
          email: r.email,
          name: r.name || r.email,
          department: r.department || 'General',
          role: r.designation || r.role || 'Staff',
          status: 'Absent',
          isAbsent: true,
          checkIn: '—',
          device: 'none',
          locationStatus: 'Absent'
        });
      }
    });
    return absent;
  }

  /* ── helpers ─────────────────────────────────────────────────────────── */
  function can(code) {
    try { return !window.__hrmsCan || window.__hrmsCan(code); } catch (_) { return true; }
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function api(path, opts) {
    return fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {}))
      .then(function (r) {
        return r.json().catch(function () { return null; }).then(function (d) {
          if (!r.ok) throw new Error((d && (d.message || d.error)) || ('HTTP ' + r.status));
          return d;
        });
      });
  }
  function toast(msg, bad) {
    var t = document.createElement('div');
    t.setAttribute('style',
      'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);z-index:100002;' +
      'background:' + (bad ? '#dc2626' : '#0f9d58') + ';color:#fff;padding:11px 20px;' +
      "border-radius:9px;font:600 13px 'Segoe UI',Arial,sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.25);");
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { if (t.parentNode) t.remove(); }, 3200);
  }

  /* ── mini map ───────────────────────────────────────────────────────── */
  var TILE = 256;

  try {
    api('/api/config').then(function (cfg) {
      if (cfg && cfg.basemapTileUrl) {
        BASEMAPS.streets.url = cfg.basemapTileUrl;
        if (cfg.basemapAttribution) {
          BASEMAPS.streets.attrib = cfg.basemapAttribution;
        }
        window.__HRMS_CONFIG__ = Object.assign(window.__HRMS_CONFIG__ || {}, cfg);
      }
    }).catch(function () {});
  } catch (_) {}

  function lngToWorldX(lng, z) { return (lng + 180) / 360 * Math.pow(2, z) * TILE; }
  function latToWorldY(lat, z) {
    var r = lat * Math.PI / 180;
    return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z) * TILE;
  }
  function worldXToLng(x, z) { return x / (TILE * Math.pow(2, z)) * 360 - 180; }
  function worldYToLat(y, z) {
    var n = Math.PI - 2 * Math.PI * y / (TILE * Math.pow(2, z));
    return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }
  function metersPerPixel(lat, z) {
    return 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, z);
  }
  function haversine(aLat, aLng, bLat, bLng) {
    var R = 6371000, rad = function (d) { return d * Math.PI / 180; };
    var dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  function prettyDistance(m) {
    if (m == null) return '';
    return m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(m < 10000 ? 2 : 1) + ' km';
  }
  /* Biggest zoom at which `spanMeters` still fits inside `px`. */
  function fitZoom(lat, spanMeters, px) {
    for (var z = 18; z >= 2; z--) {
      if (spanMeters / metersPerPixel(lat, z) <= px) return z;
    }
    return 2;
  }

  /*
   * opts: { lat, lng, radius, label,        -- the fence (required)
   *         pointLat, pointLng, pointLabel, -- the check-in (optional)
   *         width, height, basemap }
   */
  function renderMap(opts) {
    var W = opts.width || 380, H = opts.height || 240;
    var fLat = Number(opts.lat), fLng = Number(opts.lng);
    if (!isFinite(fLat) || !isFinite(fLng)) {
      return '<div class="haa-empty">No coordinates to plot.</div>';
    }
    var radius = Number(opts.radius) || 0;
    var hasPoint = isFinite(Number(opts.pointLat)) && isFinite(Number(opts.pointLng));
    var pLat = Number(opts.pointLat), pLng = Number(opts.pointLng);

    // Frame both the fence circle and the check-in, with a little margin.
    var dist = hasPoint ? haversine(fLat, fLng, pLat, pLng) : 0;
    var span = Math.max(radius * 2.6, hasPoint ? dist * 2.4 : 0, 120);
    var z = fitZoom(fLat, span, Math.min(W, H));

    // Centre between the two points so neither falls off the edge.
    var cLat = hasPoint ? (fLat + pLat) / 2 : fLat;
    var cLng = hasPoint ? (fLng + pLng) / 2 : fLng;
    var originX = lngToWorldX(cLng, z) - W / 2;
    var originY = latToWorldY(cLat, z) - H / 2;
    var toX = function (lng) { return lngToWorldX(lng, z) - originX; };
    var toY = function (lat) { return latToWorldY(lat, z) - originY; };

    // Tiles covering the viewport.
    var tileUrlTemplate = getEffectiveTileUrl(opts.basemap);
    var attribText = getEffectiveAttrib(opts.basemap);
    var tiles = '';
    var n = Math.pow(2, z);
    var x0 = Math.floor(originX / TILE), x1 = Math.floor((originX + W) / TILE);
    var y0 = Math.floor(originY / TILE), y1 = Math.floor((originY + H) / TILE);
    for (var tx = x0; tx <= x1; tx++) {
      for (var ty = y0; ty <= y1; ty++) {
        if (ty < 0 || ty >= n) continue;                 // above the pole / below it
        var wrapped = ((tx % n) + n) % n;                // wrap across the date line
        var url = tileUrlTemplate.replace('{z}', z).replace('{x}', wrapped).replace('{y}', ty);
        tiles += '<img src="' + url + '" width="' + TILE + '" height="' + TILE + '" alt="" ' +
          'loading="lazy" style="position:absolute;left:' +
          (tx * TILE - originX) + 'px;top:' + (ty * TILE - originY) + 'px;">';
      }
    }

    var fx = toX(fLng), fy = toY(fLat);
    var rpx = radius / metersPerPixel(fLat, z);
    var isDark = isDarkTheme();
    var svg = '<svg width="' + W + '" height="' + H + '" style="position:absolute;inset:0;' +
      'pointer-events:none;overflow:visible">';
    if (hasPoint) {
      svg += '<line x1="' + fx + '" y1="' + fy + '" x2="' + toX(pLng) + '" y2="' + toY(pLat) +
        '" stroke="#ef4444" stroke-width="2" stroke-dasharray="5 4"/>';
    }
    if (rpx > 0) {
      svg += '<circle cx="' + fx + '" cy="' + fy + '" r="' + rpx + '" fill="' + (isDark ? 'rgba(16,185,129,.22)' : 'rgba(15,157,88,.18)') + '" ' +
        'stroke="' + (isDark ? '#10b981' : '#0f9d58') + '" stroke-width="2.5"/>';
    }
    svg += '<circle cx="' + fx + '" cy="' + fy + '" r="6" fill="' + (isDark ? '#10b981' : '#0f9d58') + '" stroke="#fff" stroke-width="2"/>';
    if (hasPoint) {
      var px = toX(pLng), py = toY(pLat);
      svg += '<circle cx="' + px + '" cy="' + py + '" r="7" fill="#ef4444" stroke="#fff" stroke-width="2"/>';
    }
    svg += '</svg>';

    var inside = hasPoint && radius > 0 && dist <= radius;
    var caption = hasPoint
      ? '<span style="color:' + (inside ? 'var(--haa-ok-fg)' : 'var(--haa-err-fg)') + ';font-weight:700">' +
        (inside ? 'Inside' : 'Outside') + '</span> · ' + prettyDistance(dist) +
        ' from ' + esc(opts.label || 'the office')
      : esc(opts.label || '') + (radius ? ' · ' + radius + ' m radius' : '');

    return '' +
      '<div class="haa-mini-map-wrap" style="position:relative;width:' + W + 'px;height:' + H + 'px;overflow:hidden;' +
      'border:1px solid var(--haa-line);border-radius:10px;background:var(--haa-map-bg)">' +
      '<div class="haa-tiles" style="position:absolute;inset:0">' + tiles + '</div>' + svg +
      '<div style="position:absolute;right:0;bottom:0;background:var(--haa-attrib);' +
      'font-size:9px;color:var(--haa-muted);padding:1px 5px;border-radius:5px 0 0 0">' +
      esc(attribText) + '</div></div>' +
      '<div style="font-size:12px;color:var(--haa-muted);margin-top:6px">' + caption + '</div>';
  }

  /* ── Full Interactive Attendance Slippy Map & Heatmap ─────────────────── */
  function createInteractiveAttendanceMap(host) {
    var fences = (state.mapFeed && state.mapFeed.fences) || state.fences || [];
    var employees = (state.mapFeed && state.mapFeed.employees) || [];
    var absentEmployees = getAbsentEmployees();
    var allEmpsWithAbsent = employees.concat(absentEmployees);

    var mode = state.mapMode || 'markers';
    var statusFilter = state.mapFilter || 'all';
    var deptFilter = state.deptFilter || 'all';
    var activeBasemap = state.basemap || 'auto';

    function getVisibleEmployees() {
      var searchQ = (state.searchQuery || '').toLowerCase().trim();
      var pool = (statusFilter === 'absent') ? [] : employees;

      return pool.filter(function (emp) {
        if (!emp.latitude || !emp.longitude || emp.isAbsent) return false;
        if (deptFilter !== 'all' && emp.department !== deptFilter) return false;

        var lateMin = calculateLateMinutes(emp);
        if (statusFilter === 'onsite' && (!emp.geoVerified || emp.isWfh || lateMin > 0)) return false;
        if (statusFilter === 'late' && lateMin <= 0) return false;
        if (statusFilter === 'wfh' && !emp.isWfh) return false;
        if (statusFilter === 'pending' && (emp.locationStatus !== 'Pending' && emp.status !== 'Pending Review')) return false;

        if (searchQ) {
          var matchName = (emp.name || '').toLowerCase().indexOf(searchQ) >= 0;
          var matchEmail = (emp.email || '').toLowerCase().indexOf(searchQ) >= 0;
          var matchDept = (emp.department || '').toLowerCase().indexOf(searchQ) >= 0;
          var matchRole = (emp.role || '').toLowerCase().indexOf(searchQ) >= 0;
          if (!matchName && !matchEmail && !matchDept && !matchRole) return false;
        }

        return true;
      });
    }

    var defaultLat = 12.9716, defaultLng = 77.5946;
    if (fences.length && fences[0].latitude) {
      defaultLat = fences[0].latitude;
      defaultLng = fences[0].longitude;
    } else if (employees.length && employees[0].latitude) {
      defaultLat = employees[0].latitude;
      defaultLng = employees[0].longitude;
    }

    var st = {
      lat: defaultLat,
      lng: defaultLng,
      z: 14,
      isDragging: false,
      dragStartX: 0,
      dragStartY: 0,
      mapStartX: 0,
      mapStartY: 0
    };

    var container = document.createElement('div');
    container.className = 'haa-live-map-canvas-wrap';
    container.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;user-select:none;cursor:grab;background:var(--haa-map-bg,#f1f5f9);';

    var tileLayer = document.createElement('div');
    tileLayer.className = 'haa-map-tiles-layer';
    tileLayer.style.cssText = 'position:absolute;inset:0;pointer-events:none;';
    container.appendChild(tileLayer);

    var svgLayer = document.createElement('svg');
    svgLayer.className = 'haa-map-svg-layer';
    svgLayer.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible;';
    container.appendChild(svgLayer);

    var heatmapCanvas = document.createElement('canvas');
    heatmapCanvas.className = 'haa-map-heat-canvas';
    heatmapCanvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;opacity:0.85;display:' + (mode === 'heatmap' ? 'block' : 'none') + ';';
    container.appendChild(heatmapCanvas);

    var overlayLayer = document.createElement('div');
    overlayLayer.className = 'haa-map-overlay-layer';
    overlayLayer.style.cssText = 'position:absolute;inset:0;pointer-events:auto;';
    container.appendChild(overlayLayer);

    /* 🛰️ Basemap Switcher Floating Control */
    var basemapControl = document.createElement('div');
    basemapControl.className = 'haa-map-basemap-ctrl';
    basemapControl.style.cssText = 'position:absolute;left:14px;top:14px;display:inline-flex;gap:3px;background:var(--haa-surface,#fff);padding:3px;border-radius:8px;border:1px solid var(--haa-line,#cbd5e1);box-shadow:0 3px 10px rgba(0,0,0,0.14);z-index:30;';
    
    function currentEffectiveBasemap() {
      if (activeBasemap && activeBasemap !== 'auto') return activeBasemap;
      return isDarkTheme() ? 'dark' : 'streets';
    }

    function renderBasemapButtons() {
      var eff = currentEffectiveBasemap();
      basemapControl.innerHTML =
        '<button class="haa-map-base-btn ' + (eff === 'streets' ? 'on' : '') + '" data-base="streets" title="Street Map" style="padding:4px 9px;border-radius:6px;border:none;background:' + (eff === 'streets' ? 'var(--haa-accent,#4f46e5)' : 'transparent') + ';color:' + (eff === 'streets' ? '#fff' : 'var(--haa-text,#0f172a)') + ';font-size:11px;font-weight:700;cursor:pointer;">🗺️ Streets</button>' +
        '<button class="haa-map-base-btn ' + (eff === 'satellite' ? 'on' : '') + '" data-base="satellite" title="Satellite Imagery" style="padding:4px 9px;border-radius:6px;border:none;background:' + (eff === 'satellite' ? 'var(--haa-accent,#4f46e5)' : 'transparent') + ';color:' + (eff === 'satellite' ? '#fff' : 'var(--haa-text,#0f172a)') + ';font-size:11px;font-weight:700;cursor:pointer;">🛰️ Satellite</button>' +
        '<button class="haa-map-base-btn ' + (eff === 'dark' ? 'on' : '') + '" data-base="dark" title="Dark Map" style="padding:4px 9px;border-radius:6px;border:none;background:' + (eff === 'dark' ? 'var(--haa-accent,#4f46e5)' : 'transparent') + ';color:' + (eff === 'dark' ? '#fff' : 'var(--haa-text,#0f172a)') + ';font-size:11px;font-weight:700;cursor:pointer;">🌙 Dark</button>' +
        '<button class="haa-map-base-btn ' + (eff === 'topo' ? 'on' : '') + '" data-base="topo" title="Topographic Map" style="padding:4px 9px;border-radius:6px;border:none;background:' + (eff === 'topo' ? 'var(--haa-accent,#4f46e5)' : 'transparent') + ';color:' + (eff === 'topo' ? '#fff' : 'var(--haa-text,#0f172a)') + ';font-size:11px;font-weight:700;cursor:pointer;">🏔️ Topo</button>';

      var baseBtns = basemapControl.querySelectorAll('[data-base]');
      for (var b = 0; b < baseBtns.length; b++) {
        (function (btn) {
          btn.onclick = function (e) {
            e.stopPropagation();
            var bmKey = btn.getAttribute('data-base');
            activeBasemap = state.basemap = bmKey;
            renderBasemapButtons();
            attrib.textContent = getEffectiveAttrib(activeBasemap);
            redraw();
          };
        })(baseBtns[b]);
      }
    }
    renderBasemapButtons();
    container.appendChild(basemapControl);

    /* Zoom Controls */
    var zoomWrap = document.createElement('div');
    zoomWrap.className = 'haa-map-zoom-controls';
    zoomWrap.style.cssText = 'position:absolute;right:14px;top:14px;display:flex;flex-direction:column;gap:4px;z-index:30;';
    zoomWrap.innerHTML =
      '<button class="haa-map-zbtn" id="haa-z-in" title="Zoom In" style="width:34px;height:34px;border-radius:8px;border:1px solid var(--haa-line,#cbd5e1);background:var(--haa-surface,#fff);color:var(--haa-text,#0f172a);font-weight:700;font-size:16px;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,0.15);">+</button>' +
      '<button class="haa-map-zbtn" id="haa-z-out" title="Zoom Out" style="width:34px;height:34px;border-radius:8px;border:1px solid var(--haa-line,#cbd5e1);background:var(--haa-surface,#fff);color:var(--haa-text,#0f172a);font-weight:700;font-size:16px;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,0.15);">−</button>' +
      '<button class="haa-map-zbtn" id="haa-z-fit" title="Fit All Employees & Offices" style="width:34px;height:34px;border-radius:8px;border:1px solid var(--haa-line,#cbd5e1);background:var(--haa-surface,#fff);color:var(--haa-text,#0f172a);font-size:13px;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(0,0,0,0.15);">🎯</button>';
    container.appendChild(zoomWrap);

    var attrib = document.createElement('div');
    attrib.style.cssText = 'position:absolute;right:0;bottom:0;background:var(--haa-attrib,rgba(15,23,42,0.75));font-size:9px;color:var(--haa-muted,#fff);padding:2px 8px;border-radius:5px 0 0 0;z-index:20;';
    attrib.textContent = getEffectiveAttrib(activeBasemap);
    container.appendChild(attrib);

    host.innerHTML = '';
    host.appendChild(container);

    function nearestOfficeFence(lat, lng) {
      var best = null, bestD = Infinity;
      fences.forEach(function (f) {
        if (!f.latitude || !f.longitude) return;
        var d = haversine(lat, lng, Number(f.latitude), Number(f.longitude));
        if (d < bestD) { bestD = d; best = f; }
      });
      return { fence: best, distanceMeters: bestD };
    }

    /* ── Attendance heatmap ──────────────────────────────────────────────
       Check-in density over a period (Today / 7 / 30 / 90 days) from
       /api/attendance/heatmap, not just today's live pins — with nobody
       checked in yet the old heatmap was simply blank. Points are drawn as
       alpha blobs on an offscreen canvas and then coloured blue→red by
       density, so busy places glow and stray check-ins stay faint. */
    var heat = { days: state.heatDays || 30, key: '', data: null, loading: false, error: '', fitted: false };
    var HEAT_PERIODS = [[1, 'Today'], [7, '7 days'], [30, '30 days'], [90, '90 days']];
    var heatLut = null;
    function heatPalette() {
      if (heatLut) return heatLut;
      var c = document.createElement('canvas'); c.width = 256; c.height = 1;
      var g = c.getContext('2d');
      var gr = g.createLinearGradient(0, 0, 256, 0);
      gr.addColorStop(0, '#3b82f6'); gr.addColorStop(0.35, '#10b981'); gr.addColorStop(0.6, '#eab308');
      gr.addColorStop(0.8, '#f97316'); gr.addColorStop(1, '#ef4444');
      g.fillStyle = gr; g.fillRect(0, 0, 256, 1);
      heatLut = g.getImageData(0, 0, 256, 1).data;
      return heatLut;
    }
    function heatUrl() {
      return '/api/attendance/heatmap?days=' + heat.days +
        (deptFilter && deptFilter !== 'all' ? '&department=' + encodeURIComponent(deptFilter) : '');
    }
    function loadHeat() {
      var key = heatUrl();
      if (heat.key === key) return;
      heat.key = key; heat.loading = true; heat.data = null; heat.error = '';
      renderHeatPanel();
      api(key).then(function (d) {
        if (heat.key !== key) return;
        heat.loading = false; heat.data = d || { points: [] };
        if (!heat.fitted && heat.data.points && heat.data.points.length) { heat.fitted = true; fitToHeat(); }
        redraw();
      }).catch(function (e) {
        if (heat.key !== key) return;
        heat.loading = false; heat.error = e.message || 'Could not load the heatmap.'; heat.data = { points: [] };
        redraw();
      });
    }
    function fitToHeat() {
      var pts = heat.data.points;
      var minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
      pts.forEach(function (q) {
        minLat = Math.min(minLat, q.lat); maxLat = Math.max(maxLat, q.lat);
        minLng = Math.min(minLng, q.lng); maxLng = Math.max(maxLng, q.lng);
      });
      var W0 = container.clientWidth || 800, H0 = container.clientHeight || 560;
      var z = 16;
      for (; z > 3; z--) {
        var spanX = lngToWorldX(maxLng, z) - lngToWorldX(minLng, z);
        var spanY = latToWorldY(minLat, z) - latToWorldY(maxLat, z);
        if (spanX <= W0 * 0.7 && spanY <= H0 * 0.7) break;
      }
      st.lat = (minLat + maxLat) / 2; st.lng = (minLng + maxLng) / 2; st.z = z;
    }
    function drawHeat(ctx, W, H, toX, toY) {
      var pts = (heat.data && heat.data.points) || [];
      if (!pts.length) return;
      var radius = Math.max(16, Math.min(48, 4 + st.z * 2.6));
      var maxW = 1;
      pts.forEach(function (q) { if (q.weight > maxW) maxW = q.weight; });
      var off = document.createElement('canvas'); off.width = W; off.height = H;
      var o = off.getContext('2d');
      pts.forEach(function (q) {
        var x = toX(q.lng), y = toY(q.lat);
        if (x < -radius || y < -radius || x > W + radius || y > H + radius) return;
        var a = Math.min(1, 0.18 + 0.82 * Math.log(1 + q.weight) / Math.log(1 + maxW));
        var g = o.createRadialGradient(x, y, 0, x, y, radius);
        g.addColorStop(0, 'rgba(0,0,0,' + a + ')');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        o.fillStyle = g;
        o.fillRect(x - radius, y - radius, radius * 2, radius * 2);
      });
      var img = o.getImageData(0, 0, W, H), d = img.data, lut = heatPalette();
      for (var i = 0; i < d.length; i += 4) {
        var al = d[i + 3];
        if (al < 6) { d[i + 3] = 0; continue; }
        d[i] = lut[al * 4]; d[i + 1] = lut[al * 4 + 1]; d[i + 2] = lut[al * 4 + 2];
        d[i + 3] = Math.min(225, 50 + al * 0.8);
      }
      ctx.putImageData(img, 0, 0);
    }
    function fmtDay(iso) {
      var dd = new Date(iso + 'T00:00:00');
      return isNaN(dd) ? iso : dd.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
    }
    var heatPanel = document.createElement('div');
    heatPanel.className = 'haa-heat-panel';
    heatPanel.style.cssText = 'position:absolute;left:14px;bottom:14px;z-index:30;background:var(--haa-surface,#fff);' +
      'color:var(--haa-text,#0f172a);border:1px solid var(--haa-line,#cbd5e1);border-radius:10px;padding:9px 11px;' +
      'box-shadow:0 4px 14px rgba(0,0,0,0.16);font:12px \'Segoe UI\',Arial,sans-serif;display:none;max-width:calc(100% - 28px);';
    ['mousedown', 'mouseup', 'click', 'dblclick', 'touchstart'].forEach(function (ev) {
      heatPanel.addEventListener(ev, function (e) { e.stopPropagation(); });
    });
    heatPanel.addEventListener('wheel', function (e) { e.stopPropagation(); }, { passive: true });
    container.appendChild(heatPanel);
    var heatEmpty = document.createElement('div');
    heatEmpty.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:29;display:none;' +
      'background:var(--haa-surface,#fff);color:var(--haa-text,#0f172a);border:1px solid var(--haa-line,#cbd5e1);border-radius:10px;' +
      'padding:12px 16px;font:13px \'Segoe UI\',Arial,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,0.18);text-align:center;pointer-events:none;max-width:80%;';
    container.appendChild(heatEmpty);
    function renderHeatPanel() {
      var on = mode === 'heatmap';
      heatPanel.style.display = on ? '' : 'none';
      var d = heat.data;
      var empty = on && !heat.loading && d && !(d.points || []).length;
      heatEmpty.style.display = (on && (heat.loading || empty)) ? '' : 'none';
      heatEmpty.textContent = heat.loading ? 'Loading heatmap…'
        : (heat.error ? heat.error
           : 'No check-ins with a location ' + (heat.days === 1 ? 'today' : 'in the last ' + heat.days + ' days') +
             (deptFilter && deptFilter !== 'all' ? ' for ' + deptFilter : '') + '. Try a longer period.');
      if (!on) return;
      var chips = HEAT_PERIODS.map(function (pp) {
        var sel = pp[0] === heat.days;
        return '<button type="button" data-heat-days="' + pp[0] + '" style="border:1px solid ' + (sel ? 'var(--haa-accent,#4f46e5)' : 'var(--haa-line,#cbd5e1)') +
          ';background:' + (sel ? 'var(--haa-accent,#4f46e5)' : 'transparent') + ';color:' + (sel ? '#fff' : 'inherit') +
          ';border-radius:14px;padding:3px 10px;font:600 11px \'Segoe UI\',Arial,sans-serif;cursor:pointer;">' + pp[1] + '</button>';
      }).join('');
      var summary = heat.loading ? 'Loading…'
        : (d ? (d.checkins || 0) + ' check-in' + (d.checkins === 1 ? '' : 's') + ' · ' + (d.people || 0) + ' ' + (d.people === 1 ? 'person' : 'people') +
               (d.from ? ' · ' + (d.from === d.to ? fmtDay(d.to) : fmtDay(d.from) + ' – ' + fmtDay(d.to)) : '') : '');
      heatPanel.innerHTML =
        '<div style="display:flex;gap:4px;flex-wrap:wrap;margin-bottom:7px;">' + chips + '</div>' +
        '<div style="display:flex;align-items:center;gap:7px;font-size:10.5px;color:var(--haa-muted,#64748b);">' +
        '<span>Fewer</span><span style="flex:1;min-width:90px;height:7px;border-radius:4px;background:linear-gradient(90deg,#3b82f6,#10b981,#eab308,#f97316,#ef4444);"></span><span>More check-ins</span></div>' +
        '<div style="margin-top:6px;font-size:11px;color:var(--haa-muted,#64748b);">' + esc(summary) + '</div>';
      heatPanel.querySelectorAll('[data-heat-days]').forEach(function (b) {
        b.onclick = function () {
          heat.days = state.heatDays = Number(b.getAttribute('data-heat-days'));
          heat.fitted = false;
          redraw();
        };
      });
    }

    function redraw() {
      var W = container.clientWidth || 800;
      var H = container.clientHeight || 560;
      if (W < 10 || H < 10) return;

      var visibleEmps = getVisibleEmployees();

      var originX = lngToWorldX(st.lng, st.z) - W / 2;
      var originY = latToWorldY(st.lat, st.z) - H / 2;
      var toX = function (lng) { return lngToWorldX(lng, st.z) - originX; };
      var toY = function (lat) { return latToWorldY(lat, st.z) - originY; };

      // 1. Render Tiles for Active Basemap
      tileLayer.className = (activeBasemap === 'satellite') ? 'haa-map-tiles-layer no-filter' : 'haa-tiles haa-map-tiles-layer';
      var tilesHtml = '';
      var n = Math.pow(2, st.z);
      var x0 = Math.floor(originX / TILE), x1 = Math.floor((originX + W) / TILE);
      var y0 = Math.floor(originY / TILE), y1 = Math.floor((originY + H) / TILE);
      var currentTileUrlTemplate = getEffectiveTileUrl(activeBasemap);
      attrib.textContent = getEffectiveAttrib(activeBasemap);

      for (var tx = x0; tx <= x1; tx++) {
        for (var ty = y0; ty <= y1; ty++) {
          if (ty < 0 || ty >= n) continue;
          var wrapped = ((tx % n) + n) % n;
          var url = currentTileUrlTemplate.replace('{z}', st.z).replace('{x}', wrapped).replace('{y}', ty);
          tilesHtml += '<img src="' + url + '" width="' + TILE + '" height="' + TILE + '" alt="" ' +
            'loading="lazy" style="position:absolute;left:' +
            (tx * TILE - originX) + 'px;top:' + (ty * TILE - originY) + 'px;">';
        }
      }
      tileLayer.innerHTML = tilesHtml;

      // 2. SVG Geofence circles & Measurement rings
      var svgHtml = '';
      fences.forEach(function (f) {
        if (!f.latitude || !f.longitude) return;
        var fx = toX(f.longitude), fy = toY(f.latitude);
        var rMeters = Number(f.radiusMeters || f.radius_meters) || 200;
        var rPx = rMeters / metersPerPixel(f.latitude, st.z);
        var fenceColor = f.isHome ? '#8b5cf6' : '#3b82f6';
        var fillColor = f.isHome ? 'rgba(139,92,246,0.12)' : 'rgba(59,130,246,0.14)';

        svgHtml += '<circle cx="' + fx + '" cy="' + fy + '" r="' + Math.max(6, rPx) + '" ' +
          'fill="' + fillColor + '" stroke="' + fenceColor + '" stroke-width="2.5" stroke-dasharray="6 4"/>';
        svgHtml += '<circle cx="' + fx + '" cy="' + fy + '" r="5" fill="' + fenceColor + '" stroke="#fff" stroke-width="2"/>';
      });
      svgLayer.innerHTML = svgHtml;

      // 3. Attendance Heatmap (check-in density over the chosen period)
      if (mode === 'heatmap') {
        loadHeat();
        heatmapCanvas.width = W;
        heatmapCanvas.height = H;
        var ctx = heatmapCanvas.getContext('2d');
        ctx.clearRect(0, 0, W, H);
        drawHeat(ctx, W, H, toX, toY);
      }
      renderHeatPanel();

      // 4. Overlays (Office Badges, Absent Roster, & Employee Markers/Clusters)
      overlayLayer.innerHTML = '';

      // 🔴 Dedicated Absent Roster Panel when filtering by Absent
      if (statusFilter === 'absent') {
        var absentCard = document.createElement('div');
        absentCard.className = 'haa-absent-roster-panel';
        absentCard.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);' +
          'background:var(--haa-surface,#fff);color:var(--haa-text,#0f172a);border-radius:14px;padding:20px;' +
          'box-shadow:0 20px 60px rgba(0,0,0,0.4);border:1px solid var(--haa-line,#cbd5e1);z-index:50;width:92%;' +
          'max-width:540px;max-height:80%;display:flex;flex-direction:column;font-family:\'Segoe UI\',Arial,sans-serif;animation:haa-pop-in 0.18s ease;pointer-events:auto;user-select:text;cursor:default;';

        absentCard.onmousedown = function (e) { e.stopPropagation(); };
        absentCard.onmouseup = function (e) { e.stopPropagation(); };
        absentCard.onclick = function (e) { e.stopPropagation(); };
        absentCard.addEventListener('wheel', function (e) { e.stopPropagation(); }, { passive: false });

        var absentRowsHtml = absentEmployees.map(function (emp) {
          var initials = (emp.name || 'U').split(' ').map(function (w) { return w[0]; }).join('').toUpperCase().slice(0, 2);
          return '<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px;border-bottom:1px solid var(--haa-line2,#f1f5f9);">' +
            '  <div style="display:flex;align-items:center;gap:10px;min-width:0;">' +
            '    <div style="width:36px;height:36px;border-radius:50%;background:#fee2e2;color:#b91c1c;border:2px solid #ef4444;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:12px;flex-shrink:0;">' + esc(initials) + '</div>' +
            '    <div style="min-width:0;">' +
            '      <div style="font-weight:700;font-size:13px;color:var(--haa-text,#0f172a);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + esc(emp.name) + '</div>' +
            '      <div style="font-size:11px;color:var(--haa-muted,#64748b);">' + esc(emp.department) + ' · ' + esc(emp.role || 'Staff') + '</div>' +
            '    </div>' +
            '  </div>' +
            '  <div style="display:flex;align-items:center;gap:8px;flex-shrink:0;">' +
            '    <button type="button" class="haa-btn haa-remind-btn" data-name="' + esc(emp.name) + '" data-email="' + esc(emp.email || '') + '" style="font-size:11px;padding:5px 12px;height:30px;cursor:pointer;border-radius:6px;background:var(--haa-accent,#4f46e5);color:#fff;border:none;font-weight:700;display:inline-flex;align-items:center;gap:4px;">📲 Remind</button>' +
            '    <a href="' + ('/hr/hris' + (emp.email ? '/' + encodeURIComponent(emp.email) : '')) + '" style="font-size:11px;color:var(--haa-link,#4f46e5);font-weight:600;padding:4px 6px;text-decoration:none;">Profile →</a>' +
            '  </div>' +
            '</div>';
        }).join('');

        absentCard.innerHTML =
          '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;padding-bottom:10px;border-bottom:1px solid var(--haa-line,#cbd5e1);">' +
          '  <div style="display:flex;align-items:center;gap:8px;">' +
          '    <span style="font-size:18px;">🔴</span>' +
          '    <strong style="font-size:15px;color:var(--haa-text,#0f172a);">Absent / Unaccounted Staff</strong>' +
          '    <span style="background:var(--haa-err-bg,#fee2e2);color:var(--haa-err-fg,#b91c1c);font-weight:700;font-size:11px;padding:2px 8px;border-radius:12px;">' + absentEmployees.length + ' absent</span>' +
          '  </div>' +
          '  <div style="display:flex;align-items:center;gap:8px;">' +
          (absentEmployees.length > 0 ? '    <button id="haa-remind-all-btn" class="haa-btn" style="font-size:11px;padding:4px 10px;height:28px;cursor:pointer;border-radius:6px;background:var(--haa-accent,#4f46e5);color:#fff;border:none;font-weight:700;display:inline-flex;align-items:center;gap:4px;">📲 Remind All</button>' : '') +
          '    <button id="haa-absent-close" style="background:none;border:none;color:var(--haa-muted,#64748b);font-size:18px;cursor:pointer;padding:2px 8px;line-height:1;border-radius:4px;">✕</button>' +
          '  </div>' +
          '</div>' +
          '<div style="font-size:12px;color:var(--haa-muted,#64748b);margin-bottom:10px;">Enrolled staff who have not checked in today:</div>' +
          '<div id="haa-absent-scroll-list" style="overflow-y:auto;max-height:280px;padding-right:6px;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;">' + (absentRowsHtml || '<div class="haa-empty">No absent staff today! 🎉</div>') + '</div>';

        overlayLayer.appendChild(absentCard);

        absentCard.querySelector('#haa-absent-close').onclick = function (e) {
          e.stopPropagation();
          var allBtn = document.querySelector('[data-map-flt="all"]');
          if (allBtn) allBtn.click();
        };

        var remindBtns = absentCard.querySelectorAll('.haa-remind-btn');
        for (var rb = 0; rb < remindBtns.length; rb++) {
          (function (btn) {
            btn.onclick = function (e) {
              e.stopPropagation();
              e.preventDefault();
              var empName = btn.getAttribute('data-name');
              var empEmail = btn.getAttribute('data-email');
              if (!empEmail) {
                toast('No email found for ' + empName, true);
                return;
              }
              btn.disabled = true;
              btn.textContent = '⏳ Sending...';
              api('/api/attendance/remind', {
                method: 'POST',
                body: JSON.stringify({ email: empEmail, name: empName })
              }).then(function () {
                btn.style.background = '#10b981';
                btn.textContent = '✓ Reminded';
                toast('Check-in reminder notification sent to ' + empName);
              }).catch(function (err) {
                btn.disabled = false;
                btn.style.background = 'var(--haa-accent,#4f46e5)';
                btn.textContent = '📲 Remind';
                toast('Failed to send reminder: ' + (err.message || err), true);
              });
            };
          })(remindBtns[rb]);
        }

        var remindAllBtn = absentCard.querySelector('#haa-remind-all-btn');
        if (remindAllBtn && absentEmployees.length > 0) {
          remindAllBtn.onclick = function (e) {
            e.stopPropagation();
            e.preventDefault();
            var emails = absentEmployees.map(function (emp) { return emp.email; }).filter(Boolean);
            if (!emails.length) {
              toast('No employee emails available to remind', true);
              return;
            }
            remindAllBtn.disabled = true;
            remindAllBtn.textContent = '⏳ Sending...';
            api('/api/attendance/remind', {
              method: 'POST',
              body: JSON.stringify({ emails: emails })
            }).then(function () {
              remindAllBtn.style.background = '#10b981';
              remindAllBtn.textContent = '✓ Reminded All (' + emails.length + ')';
              var allBtns = absentCard.querySelectorAll('.haa-remind-btn');
              for (var i = 0; i < allBtns.length; i++) {
                allBtns[i].disabled = true;
                allBtns[i].style.background = '#10b981';
                allBtns[i].textContent = '✓ Reminded';
              }
              toast('Check-in reminder notifications sent to all ' + emails.length + ' absent staff');
            }).catch(function (err) {
              remindAllBtn.disabled = false;
              remindAllBtn.style.background = 'var(--haa-accent,#4f46e5)';
              remindAllBtn.textContent = '📲 Remind All';
              toast('Failed to send reminders: ' + (err.message || err), true);
            });
          };
        }
      }

      // 🏢 / 🏠 Location labels — short, readable and never stacked.
      // Homes show the owner's first name (not "Home — <email>"), long names
      // are cut with the full text in the tooltip, and labels are placed in
      // priority order (offices, busy homes, idle homes): one that would
      // overlap an earlier label tries a slot above/below, else it shrinks to
      // an icon chip. Idle homes (0 remote) are always just a small icon.
      var placedRects = [];
      // Home labels show the owner's profile picture (initials until it loads,
      // or when there is none). /api/avatars/<email> needs the caller header,
      // which an <img src> cannot send, so it is fetched once and kept as an
      // object URL for the session.
      var PIC = window.__haaFencePics || (window.__haaFencePics = {});
      function picImg(url) {
        return '<img src="' + esc(url) + '" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block;">';
      }
      function loadPic(em) {
        PIC[em] = { pending: true };
        fetch('/api/avatars/' + encodeURIComponent(em), { headers: { Accept: 'image/*,*/*;q=0.8' } })
          .then(function (r) { return r.ok ? r.blob() : null; })
          .then(function (b) {
            PIC[em] = (b && /^image\//.test(b.type)) ? URL.createObjectURL(b) : null;
            if (!PIC[em]) return;
            document.querySelectorAll('.haa-fence-av').forEach(function (el) {
              if (el.getAttribute('data-pic-email') === em) el.innerHTML = picImg(PIC[em]);
            });
          })
          .catch(function () { PIC[em] = null; });
      }
      function ownerAvatar(f, owner, size) {
        var em = String(f.ownerEmail || '').toLowerCase();
        var ini = owner.full.split(/\s+/).map(function (w) { return w.charAt(0); }).join('').toUpperCase().slice(0, 2) || '?';
        var c = PIC[em];
        if (em && c === undefined) loadPic(em);
        return '<span class="haa-fence-av" data-pic-email="' + esc(em) + '" style="width:' + size + 'px;height:' + size + 'px;border-radius:50%;' +
          'background:linear-gradient(135deg,#8b5cf6,#6366f1);color:#fff;font-size:' + Math.round(size * 0.42) + 'px;font-weight:700;' +
          'display:inline-flex;align-items:center;justify-content:center;overflow:hidden;flex-shrink:0;">' +
          (typeof c === 'string' ? picImg(c) : esc(ini)) + '</span>';
      }
      function shortText(s, n) { s = String(s || '').trim(); return s.length > n ? s.slice(0, n - 1).trim() + '…' : s; }
      function homeOwnerName(f) {
        var emp = employees.filter(function (e) { return e.email && e.email === f.ownerEmail; })[0];
        var full = (f.ownerName || (emp && emp.name) || '').replace(/\s+/g, ' ').trim();
        if (!full) {
          var local = String(f.ownerEmail || '').split('@')[0].split(/[._\-+]/)[0] || 'Home';
          full = local.charAt(0).toUpperCase() + local.slice(1);
        }
        return { first: full.split(/\s+/)[0], full: full };
      }
      function overlaps(r) {
        for (var i = 0; i < placedRects.length; i++) {
          var q = placedRects[i];
          if (r.x < q.x + q.w + 4 && r.x + r.w + 4 > q.x && r.y < q.y + q.h + 3 && r.y + r.h + 3 > q.y) return true;
        }
        return false;
      }
      var fenceItems = fences.filter(function (f) { return f.latitude && f.longitude; }).map(function (f) {
        var onSiteEmpsInFence = employees.filter(function (emp) {
          if (emp.latitude == null || emp.longitude == null || emp.isAbsent) return false;
          if (f.isHome) return emp.isWfh && emp.email === f.ownerEmail;
          if (!emp.geoVerified || emp.isWfh) return false;
          var d = haversine(emp.latitude, emp.longitude, f.latitude, f.longitude);
          return d <= (Number(f.radiusMeters || f.radius_meters) || 200) + 60 || emp.isSimulatedCoord;
        });
        var countNum = (f.activeCount != null && f.activeCount > 0) ? f.activeCount : onSiteEmpsInFence.length;
        return { f: f, count: countNum, x: toX(f.longitude), y: toY(f.latitude),
                 rank: f.isHome ? (countNum > 0 ? 1 : 2) : 0 };
      }).filter(function (it) { return it.x > -120 && it.x < W + 120 && it.y > -60 && it.y < H + 60; });
      fenceItems.sort(function (a, b) { return a.rank - b.rank || b.count - a.count; });

      fenceItems.forEach(function (it) {
        var f = it.f, fx = it.x, fy = it.y, countNum = it.count;
        var color = f.isHome ? '#8b5cf6' : '#3b82f6';
        var iconPrefix = f.isHome ? '🏠 ' : '🏢 ';
        var labelSuffix = f.isHome ? ' remote' : ' on-site';
        var owner = f.isHome ? homeOwnerName(f) : null;
        var fullName = f.isHome ? owner.full + '’s home' + (f.ownerEmail ? ' (' + f.ownerEmail + ')' : '') : (f.name || 'Office');
        var shortName = f.isHome ? shortText(owner.first, 14) : shortText(f.name || 'Office', 20);
        var tip = fullName + ' — ' + countNum + labelSuffix + (countNum ? ' now' : '');

        var lbl = document.createElement('div');
        lbl.className = 'haa-map-fence-badge';
        lbl.title = tip;
        lbl.setAttribute('aria-label', tip);
        var base = 'position:absolute;left:0;top:0;visibility:hidden;background:rgba(15,23,42,0.9);color:#fff;' +
          'border:1px solid ' + color + ';box-shadow:0 3px 12px rgba(0,0,0,0.3);white-space:nowrap;pointer-events:auto;cursor:pointer;' +
          'display:inline-flex;align-items:center;gap:5px;line-height:1;';
        var pill = function (txt) {
          return '<span style="background:' + color + ';color:#fff;border-radius:9px;padding:2px 6px;font-size:10px;font-weight:700;">' + txt + '</span>';
        };
        function asFull() {
          lbl.style.cssText = base + 'padding:' + (f.isHome ? '3px 9px 3px 3px' : '4px 9px') + ';border-radius:14px;font-size:11px;font-weight:600;z-index:' + (f.isHome ? 14 : 16) + ';';
          lbl.innerHTML = (f.isHome ? ownerAvatar(f, owner, 18) + '<span>' + esc(shortName) + '</span>'
                                    : '<span>' + iconPrefix + esc(shortName) + '</span>') + pill(countNum + labelSuffix);
        }
        function asIcon() {
          if (f.isHome) {
            lbl.style.cssText = base + 'padding:2px;border-radius:14px;border-width:2px;z-index:13;' + (countNum ? 'padding-right:5px;' : '');
            lbl.innerHTML = ownerAvatar(f, owner, 22) + (countNum ? pill(String(countNum)) : '');
            return;
          }
          lbl.style.cssText = base + 'padding:3px 6px;border-radius:12px;font-size:11px;z-index:13;';
          lbl.innerHTML = iconPrefix.trim() + (countNum ? pill(String(countNum)) : '');
        }
        if (f.isHome && !countNum) asIcon(); else asFull();
        overlayLayer.appendChild(lbl);

        // Find a free slot: above the point, higher, below, then shrink.
        function tryPlace() {
          var w = lbl.offsetWidth, h = lbl.offsetHeight;
          var slots = [fy - 22 - h, fy - 22 - 2 * h - 6, fy + 18, fy + 18 + h + 6];
          for (var s = 0; s < slots.length; s++) {
            var r = { x: fx - w / 2, y: slots[s], w: w, h: h };
            if (!overlaps(r)) return r;
          }
          return null;
        }
        var spot = tryPlace();
        if (!spot && !(f.isHome && !countNum)) { asIcon(); spot = tryPlace(); }
        if (!spot) {   // still crowded: keep the icon right on the point, behind the rest
          var w0 = lbl.offsetWidth, h0 = lbl.offsetHeight;
          spot = { x: fx - w0 / 2, y: fy - h0 / 2, w: w0, h: h0 };
          lbl.style.zIndex = 12;
        }
        placedRects.push(spot);
        lbl.style.left = Math.round(spot.x) + 'px';
        lbl.style.top = Math.round(spot.y) + 'px';
        lbl.style.visibility = 'visible';

        lbl.onclick = function (e) {
          e.stopPropagation();
          var fenceEmps = visibleEmps.filter(function (emp) {
            if (emp.latitude == null || emp.longitude == null) return false;
            if (f.isHome) return emp.isWfh && emp.email === f.ownerEmail;
            var d = haversine(emp.latitude, emp.longitude, f.latitude, f.longitude);
            return d <= (Number(f.radiusMeters || f.radius_meters) || 200) + 60 || emp.isSimulatedCoord;
          });
          if (fenceEmps.length > 0) {
            showClusterPopover(fenceEmps, fx, fy - 10, (f.isHome ? owner.full + '’s home' : iconPrefix + (f.name || 'Office')) + ' (' + fenceEmps.length + labelSuffix + ')');
          } else {
            st.lat = f.latitude;
            st.lng = f.longitude;
            st.z = Math.max(st.z, 16);
            redraw();
          }
        };
      });

      // 👥 Marker Clustering & Employee Pins
      if (mode === 'markers') {
        var clusters = [];
        var CLUSTER_RADIUS = 34;

        visibleEmps.forEach(function (emp) {
          if (!emp.latitude || !emp.longitude) return;
          var px = toX(emp.longitude), py = toY(emp.latitude);
          if (px < -80 || px > W + 80 || py < -80 || py > H + 80) return;

          var matchedCluster = null;
          for (var c = 0; c < clusters.length; c++) {
            var dx = clusters[c].x - px, dy = clusters[c].y - py;
            if (Math.sqrt(dx * dx + dy * dy) <= CLUSTER_RADIUS) {
              matchedCluster = clusters[c];
              break;
            }
          }

          if (matchedCluster) {
            matchedCluster.members.push(emp);
          } else {
            clusters.push({ x: px, y: py, lat: emp.latitude, lng: emp.longitude, members: [emp] });
          }
        });

        clusters.forEach(function (cl) {
          if (cl.members.length > 1 && st.z < 17) {
            // Clustered bubble
            var cMarker = document.createElement('div');
            cMarker.className = 'haa-map-cluster-bubble';
            cMarker.style.cssText = 'position:absolute;left:' + cl.x + 'px;top:' + cl.y + 'px;transform:translate(-50%,-50%);' +
              'width:42px;height:42px;border-radius:50%;background:linear-gradient(135deg,#4f46e5,#7c3aed);color:#fff;' +
              'display:flex;align-items:center;justify-content:center;font-weight:800;font-size:14px;border:3px solid #fff;' +
              'box-shadow:0 4px 18px rgba(79,70,229,0.55);cursor:pointer;transition:transform 0.15s;z-index:25;';
            cMarker.textContent = cl.members.length;
            cMarker.title = cl.members.length + ' employees here (click to view roster)';
            cMarker.onclick = function (e) {
              e.stopPropagation();
              showClusterPopover(cl.members, cl.x, cl.y, '👥 Checked-In Group (' + cl.members.length + ')');
            };
            overlayLayer.appendChild(cMarker);
          } else {
            // Individual Employee Pins
            var count = cl.members.length;
            cl.members.forEach(function (emp, idx) {
              var angle = (idx / count) * 2 * Math.PI;
              var offsetRadius = count > 1 ? 28 : 0;
              var pinX = cl.x + Math.cos(angle) * offsetRadius;
              var pinY = cl.y + Math.sin(angle) * offsetRadius;

              var lateMins = calculateLateMinutes(emp);
              var dotColor = emp.isAbsent ? '#ef4444'
                           : emp.isWfh ? '#8b5cf6'
                           : (lateMins > 0 ? '#f59e0b' : (emp.status === 'Pending Review' ? '#eab308' : '#10b981'));

              var initials = (emp.name || 'U').split(' ').map(function (w) { return w[0]; }).join('').toUpperCase().slice(0, 2);
              var badgeIcon = emp.isAbsent ? '🔴'
                            : emp.isWfh ? '🏠'
                            : (lateMins > 0 ? '🟠' : (emp.device === 'mobile' ? '📱' : '💻'));

              var picHtml = emp.profilePic
                ? '<img src="' + esc(emp.profilePic) + '" alt="" style="width:100%;height:100%;object-fit:cover;border-radius:50%;display:block;" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'flex\';" />' +
                  '<div style="display:none;width:100%;height:100%;align-items:center;justify-content:center;">' + esc(initials) + '</div>'
                : esc(initials);

              var eMarker = document.createElement('div');
              eMarker.className = 'haa-map-emp-pin';
              eMarker.style.cssText = 'position:absolute;left:' + pinX + 'px;top:' + pinY + 'px;transform:translate(-50%,-50%);' +
                'cursor:pointer;z-index:20;transition:transform 0.15s;';
              eMarker.innerHTML =
                '<div style="width:38px;height:38px;border-radius:50%;background:' + dotColor + ';border:3px solid #fff;' +
                'display:flex;align-items:center;justify-content:center;color:#fff;font-weight:700;font-size:12px;overflow:hidden;' +
                'box-shadow:0 4px 14px rgba(0,0,0,0.32);position:relative;" title="' + esc(emp.name) + ' (' + esc(emp.department || 'Staff') + ')">' +
                picHtml +
                (badgeIcon ? '<span style="position:absolute;bottom:-2px;right:-2px;font-size:10px;background:rgba(15,23,42,0.88);border-radius:50%;width:15px;height:15px;display:flex;align-items:center;justify-content:center;line-height:1;border:1px solid #fff;">' + badgeIcon + '</span>' : '') +
                '</div>';

              eMarker.onclick = function (e) {
                e.stopPropagation();
                showEmployeePopup(emp, pinX, pinY, count > 1 ? cl.members : null);
              };
              overlayLayer.appendChild(eMarker);
            });
          }
        });
      }
    }

    function showClusterPopover(members, px, py, title) {
      var existing = overlayLayer.querySelector('.haa-map-emp-popover');
      if (existing) existing.remove();

      var pop = document.createElement('div');
      pop.className = 'haa-map-emp-popover';
      pop.style.cssText = 'position:absolute;left:' + px + 'px;top:' + (py - 14) + 'px;transform:translate(-50%,-100%);' +
        'background:var(--haa-surface,#ffffff);color:var(--haa-text,#0f172a);border-radius:14px;padding:16px;' +
        'box-shadow:0 18px 46px rgba(0,0,0,0.32);border:1px solid var(--haa-line,#cbd5e1);z-index:50;min-width:320px;' +
        'max-width:390px;max-height:430px;display:flex;flex-direction:column;font-family:\'Segoe UI\',Arial,sans-serif;animation:haa-pop-in 0.18s ease;';

      var listHtml = members.map(function (emp, idx) {
        var lateMins = calculateLateMinutes(emp);
        var statusColor = emp.isAbsent ? '#ef4444'
                        : emp.isWfh ? '#8b5cf6'
                        : (lateMins > 0 ? '#f59e0b' : (emp.status === 'Pending Review' ? '#eab308' : '#10b981'));

        var initials = (emp.name || 'U').split(' ').map(function (w) { return w[0]; }).join('').toUpperCase().slice(0, 2);
        var avatarEl = emp.profilePic
          ? '<img src="' + esc(emp.profilePic) + '" alt="" style="width:34px;height:34px;border-radius:50%;object-fit:cover;flex-shrink:0;margin-top:2px;border:2px solid ' + statusColor + ';" onerror="this.outerHTML=\'<div style=\\\'width:34px;height:34px;border-radius:50%;background:' + statusColor + ';color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:12px;flex-shrink:0;margin-top:2px;\\\'>' + esc(initials) + '</div>\';" />'
          : '<div style="width:34px;height:34px;border-radius:50%;background:' + statusColor + ';color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:12px;flex-shrink:0;margin-top:2px;">' + esc(initials) + '</div>';

        var statusTag = emp.isAbsent ? '<span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:10px;background:rgba(239,68,68,0.15);color:#dc2626;">🔴 Absent</span>'
                      : (lateMins > 0 ? '<span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:10px;background:rgba(245,158,11,0.15);color:#d97706;">🟠 Late (' + lateMins + 'm)</span>'
                      : (emp.isWfh ? '<span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:10px;background:rgba(139,92,246,0.15);color:#7c3aed;">🏠 Remote</span>'
                      : '<span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:10px;background:rgba(16,185,129,0.15);color:#059669;">🟢 On-Site</span>'));

        return '<div class="haa-cluster-emp-row" data-cl-idx="' + idx + '" style="display:flex;align-items:flex-start;gap:10px;padding:10px 8px;border-bottom:1px solid var(--haa-line,#e2e8f0);border-radius:8px;cursor:pointer;transition:background 0.15s;">' +
          '  ' + avatarEl +
          '  <div style="flex:1;min-width:0;">' +
          '    <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">' +
          '      <div style="font-weight:700;font-size:13px;color:var(--haa-text,#0f172a);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + esc(emp.name) + '</div>' +
          '      ' + statusTag +
          '    </div>' +
          '    <div style="font-size:11px;color:var(--haa-muted,#64748b);margin-top:1px;">' + esc(emp.department) + ' · ' + esc(emp.role || 'Staff') + '</div>' +
          '    <div style="display:flex;align-items:center;justify-content:space-between;margin-top:4px;font-size:11px;color:var(--haa-muted,#64748b);">' +
          '      <span>🕒 ' + esc(emp.checkIn || '—') + ' · ' + (emp.device === 'mobile' ? '📱 Mobile' : '💻 Desktop') + '</span>' +
          '      <span style="font-size:11px;color:var(--haa-link,#4f46e5);font-weight:600;">Details →</span>' +
          '    </div>' +
          '  </div>' +
          '</div>';
      }).join('');

      pop.innerHTML =
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;padding-bottom:8px;border-bottom:1px solid var(--haa-line,#cbd5e1);">' +
        '  <div style="display:flex;align-items:center;gap:6px;font-weight:700;font-size:14px;color:var(--haa-text,#0f172a);">' +
        '    <span>' + esc(title || '👥 Checked-In Employees') + '</span>' +
        '    <span style="background:var(--haa-accent,#4f46e5);color:#fff;font-size:11px;padding:2px 8px;border-radius:12px;">' + members.length + '</span>' +
        '  </div>' +
        '  <button id="haa-pop-x" style="background:none;border:none;color:var(--haa-muted,#64748b);font-size:16px;cursor:pointer;padding:2px 6px;line-height:1;">✕</button>' +
        '</div>' +
        '<div style="overflow-y:auto;max-height:300px;padding-right:2px;">' + listHtml + '</div>';

      overlayLayer.appendChild(pop);
      pop.querySelector('#haa-pop-x').onclick = function (ev) {
        ev.stopPropagation();
        pop.remove();
      };

      var rows = pop.querySelectorAll('.haa-cluster-emp-row');
      for (var r = 0; r < rows.length; r++) {
        (function (row) {
          row.onmouseenter = function () { row.style.background = 'rgba(79,70,229,0.06)'; };
          row.onmouseleave = function () { row.style.background = 'transparent'; };
          row.onclick = function (ev) {
            ev.stopPropagation();
            var idx = parseInt(row.getAttribute('data-cl-idx'), 10);
            if (members[idx]) {
              showEmployeePopup(members[idx], px, py, members);
            }
          };
        })(rows[r]);
      }
    }

    function showEmployeePopup(emp, px, py, clusterMembers) {
      var existing = overlayLayer.querySelector('.haa-map-emp-popover');
      if (existing) existing.remove();

      var pop = document.createElement('div');
      pop.className = 'haa-map-emp-popover';
      pop.style.cssText = 'position:absolute;left:' + px + 'px;top:' + (py - 12) + 'px;transform:translate(-50%,-100%);' +
        'background:var(--haa-surface,#ffffff);color:var(--haa-text,#0f172a);border-radius:12px;padding:15px 16px;' +
        'box-shadow:0 14px 40px rgba(0,0,0,0.3);border:1px solid var(--haa-line,#cbd5e1);z-index:45;min-width:280px;' +
        'max-width:340px;font-family:\'Segoe UI\',Arial,sans-serif;animation:haa-pop-in 0.18s ease;';

      var lateMins = calculateLateMinutes(emp);
      var statusColor = emp.isAbsent ? '#ef4444'
                      : emp.isWfh ? '#8b5cf6'
                      : (lateMins > 0 ? '#f59e0b' : (emp.status === 'Pending Review' ? '#eab308' : '#10b981'));

      var initials = (emp.name || 'U').split(' ').map(function (w) { return w[0]; }).join('').toUpperCase().slice(0, 2);
      var popupAvatar = emp.profilePic
        ? '<img src="' + esc(emp.profilePic) + '" alt="" style="width:42px;height:42px;border-radius:50%;object-fit:cover;border:2.5px solid ' + statusColor + ';box-shadow:0 2px 8px rgba(0,0,0,0.15);" onerror="this.outerHTML=\'<div style=\\\'width:40px;height:40px;border-radius:50%;background:' + statusColor + ';color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;\\\'>' + esc(initials) + '</div>\';" />'
        : '<div style="width:42px;height:42px;border-radius:50%;background:' + statusColor + ';color:#fff;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;">' + esc(initials) + '</div>';

      var backBtnHtml = clusterMembers && clusterMembers.length > 1
        ? '<button id="haa-pop-back" style="background:none;border:none;color:var(--haa-link,#4f46e5);font-size:12px;cursor:pointer;padding:0;font-weight:600;display:flex;align-items:center;gap:2px;">← Back to group</button>'
        : '';

      var nearest = nearestOfficeFence(emp.latitude, emp.longitude);
      var fenceStatusHtml = '';
      if (nearest && nearest.fence) {
        var rMet = Number(nearest.fence.radiusMeters || nearest.fence.radius_meters) || 200;
        var inside = nearest.distanceMeters <= rMet;
        fenceStatusHtml = '<div style="margin-top:6px;font-size:11px;color:' + (inside ? '#059669' : '#d97706') + ';background:' + (inside ? 'rgba(16,185,129,0.08)' : 'rgba(245,158,11,0.08)') + ';padding:4px 8px;border-radius:6px;">' +
          '<strong>' + (inside ? '✅ Inside' : '⚠️ Outside') + ' ' + esc(nearest.fence.name) + ':</strong> ' +
          prettyDistance(nearest.distanceMeters) + ' from centre' +
          '</div>';
      }

      var directionsUrl = 'https://www.google.com/maps/dir/?api=1&destination=' + encodeURIComponent(emp.latitude) + ',' + encodeURIComponent(emp.longitude);

      pop.innerHTML =
        (backBtnHtml ? '<div style="margin-bottom:8px;">' + backBtnHtml + '</div>' : '') +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;">' +
        '  <div style="display:flex;align-items:center;gap:10px;">' +
        '    ' + popupAvatar +
        '    <div>' +
        '      <div style="font-weight:700;font-size:14px;color:var(--haa-text);">' + esc(emp.name) + '</div>' +
        '      <div style="font-size:11px;color:var(--haa-muted);">' + esc(emp.department) + ' · ' + esc(emp.role || 'Staff') + '</div>' +
        '    </div>' +
        '  </div>' +
        '  <button id="haa-pop-x" style="background:none;border:none;color:var(--haa-muted);font-size:16px;cursor:pointer;padding:2px 6px;">✕</button>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;padding:8px 0;border-top:1px solid var(--haa-line);border-bottom:1px solid var(--haa-line);font-size:12px;">' +
        '  <div><span style="color:var(--haa-muted);">Status:</span> <strong>' + (emp.isAbsent ? '🔴 Absent' : (lateMins > 0 ? '🟠 Late (' + lateMins + 'm)' : esc(emp.status || 'Active'))) + '</strong></div>' +
        '  <div><span style="color:var(--haa-muted);">Device:</span> ' + (emp.device === 'mobile' ? '📱 Mobile GPS' : (emp.device === 'none' ? '—' : '💻 Desktop')) + '</div>' +
        '  <div><span style="color:var(--haa-muted);">Check-In:</span> <strong>' + esc(emp.checkIn || '—') + '</strong></div>' +
        '  <div><span style="color:var(--haa-muted);">GPS Fix:</span> ' + (emp.accuracy ? '±' + Math.round(emp.accuracy) + ' m' : (emp.isSimulatedCoord ? (emp.isWfh ? 'Remote / WFH' : 'Office Geo') : 'Verified')) + '</div>' +
        '</div>' +
        fenceStatusHtml +
        '<div id="haa-pop-addr" style="margin-top:8px;font-size:11px;color:var(--haa-muted);background:var(--haa-alt,#f8fafc);padding:6px 8px;border-radius:6px;border:1px solid var(--haa-line,#e2e8f0);">' +
        '  📍 <em>Loading street address…</em>' +
        '</div>' +
        (emp.locationReason ? '<div style="margin-top:6px;font-size:11px;color:var(--haa-warn-fg);background:rgba(245,158,11,0.1);padding:6px 8px;border-radius:6px;"><strong>Note:</strong> ' + esc(emp.locationReason) + '</div>' : '') +
        '<div style="margin-top:10px;display:flex;align-items:center;justify-content:space-between;gap:6px;">' +
        '  <a href="' + directionsUrl + '" target="_blank" rel="noopener" style="font-size:11px;color:#fff;background:var(--haa-accent,#4f46e5);text-decoration:none;font-weight:700;padding:5px 10px;border-radius:6px;display:inline-flex;align-items:center;gap:4px;">🛣️ Directions</a>' +
        '  <a href="' + ('/hr/hris' + (emp.email ? '/' + encodeURIComponent(emp.email) : '')) + '" style="font-size:11px;color:var(--haa-link);text-decoration:none;font-weight:600;padding:4px 8px;">View Profile →</a>' +
        '</div>';

      overlayLayer.appendChild(pop);

      // Async reverse geocoding
      var addrEl = pop.querySelector('#haa-pop-addr');
      fetchReverseGeocode(emp.latitude, emp.longitude).then(function (addr) {
        if (addrEl && addrEl.parentNode) {
          addrEl.innerHTML = '📍 <strong>Location:</strong> ' + esc(addr);
        }
      });

      pop.querySelector('#haa-pop-x').onclick = function (ev) {
        ev.stopPropagation();
        pop.remove();
      };
      var backBtn = pop.querySelector('#haa-pop-back');
      if (backBtn) {
        backBtn.onclick = function (ev) {
          ev.stopPropagation();
          showClusterPopover(clusterMembers, px, py);
        };
      }
    }

    container.onmousedown = function (e) {
      if (e.target.closest('.haa-absent-roster-panel') || e.target.closest('.haa-map-emp-popover') || e.target.closest('.haa-map-zoom-controls') || e.target.closest('.haa-map-basemap-ctrl')) return;
      st.isDragging = true;
      st.dragStartX = e.clientX;
      st.dragStartY = e.clientY;
      st.mapStartX = lngToWorldX(st.lng, st.z);
      st.mapStartY = latToWorldY(st.lat, st.z);
      container.style.cursor = 'grabbing';
    };

    window.addEventListener('mousemove', function (e) {
      if (!st.isDragging) return;
      var dx = e.clientX - st.dragStartX;
      var dy = e.clientY - st.dragStartY;
      var newWorldX = st.mapStartX - dx;
      var newWorldY = st.mapStartY - dy;
      st.lng = worldXToLng(newWorldX, st.z);
      st.lat = worldYToLat(newWorldY, st.z);
      redraw();
    });

    window.addEventListener('mouseup', function () {
      if (st.isDragging) {
        st.isDragging = false;
        container.style.cursor = 'grab';
      }
    });

    container.addEventListener('wheel', function (e) {
      if (e.target.closest('.haa-absent-roster-panel') || e.target.closest('.haa-map-emp-popover')) return;
      e.preventDefault();
      if (e.deltaY < 0) {
        st.z = Math.min(18, st.z + 1);
      } else {
        st.z = Math.max(3, st.z - 1);
      }
      redraw();
    }, { passive: false });

    zoomWrap.querySelector('#haa-z-in').onclick = function (e) {
      e.stopPropagation();
      st.z = Math.min(18, st.z + 1);
      redraw();
    };
    zoomWrap.querySelector('#haa-z-out').onclick = function (e) {
      e.stopPropagation();
      st.z = Math.max(3, st.z - 1);
      redraw();
    };
    zoomWrap.querySelector('#haa-z-fit').onclick = function (e) {
      e.stopPropagation();
      var pts = [];
      fences.forEach(function (f) { if (f.latitude && f.longitude) pts.push([f.latitude, f.longitude]); });
      getVisibleEmployees().forEach(function (e) { if (e.latitude && e.longitude) pts.push([e.latitude, e.longitude]); });
      if (pts.length) {
        var minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
        pts.forEach(function (p) {
          minLat = Math.min(minLat, p[0]); maxLat = Math.max(maxLat, p[0]);
          minLng = Math.min(minLng, p[1]); maxLng = Math.max(maxLng, p[1]);
        });
        st.lat = (minLat + maxLat) / 2;
        st.lng = (minLng + maxLng) / 2;
        var maxSpan = Math.max(maxLat - minLat, maxLng - minLng);
        st.z = maxSpan < 0.03 ? 14 : maxSpan < 0.12 ? 12 : maxSpan < 0.6 ? 10 : maxSpan < 2.5 ? 8 : 6;
      } else if (fences.length && fences[0].latitude) {
        st.lat = fences[0].latitude;
        st.lng = fences[0].longitude;
        st.z = 13;
      }
      redraw();
    };

    redraw();

    return {
      setMode: function (m) {
        mode = state.mapMode = m;
        heatmapCanvas.style.display = (mode === 'heatmap' ? 'block' : 'none');
        redraw();
      },
      setFilter: function (flt) {
        statusFilter = state.mapFilter = flt;
        if (flt === 'wfh') {
          var wfhEmp = employees.find(function (e) { return e.isWfh && e.latitude && e.longitude; });
          if (wfhEmp) { st.lat = wfhEmp.latitude; st.lng = wfhEmp.longitude; st.z = 14; }
        } else if (flt === 'onsite') {
          var onsiteEmp = employees.find(function (e) { return !e.isWfh && e.geoVerified && e.latitude && e.longitude; });
          if (onsiteEmp) { st.lat = onsiteEmp.latitude; st.lng = onsiteEmp.longitude; st.z = 14; }
        } else if (flt === 'late') {
          var lateEmp = employees.find(function (e) { return calculateLateMinutes(e) > 0 && e.latitude && e.longitude; });
          if (lateEmp) { st.lat = lateEmp.latitude; st.lng = lateEmp.longitude; st.z = 14; }
        } else if (flt === 'all') {
          var pts = [];
          fences.forEach(function (f) { if (f.latitude && f.longitude) pts.push([f.latitude, f.longitude]); });
          employees.forEach(function (e) { if (e.latitude && e.longitude) pts.push([e.latitude, e.longitude]); });
          if (pts.length) {
            var minLat = 90, maxLat = -90, minLng = 180, maxLng = -180;
            pts.forEach(function (p) {
              minLat = Math.min(minLat, p[0]); maxLat = Math.max(maxLat, p[0]);
              minLng = Math.min(minLng, p[1]); maxLng = Math.max(maxLng, p[1]);
            });
            st.lat = (minLat + maxLat) / 2;
            st.lng = (minLng + maxLng) / 2;
          }
        }
        redraw();
      },
      setDept: function (dept) {
        deptFilter = state.deptFilter = dept;
        redraw();
      },
      setSearch: function (q) {
        state.searchQuery = q;
        redraw();
      },
      panTo: function (lat, lng, zoom) {
        st.lat = lat;
        st.lng = lng;
        if (zoom) st.z = zoom;
        redraw();
      },
      refresh: function () {
        redraw();
      },
      setBasemap: function (bmKey) {
        activeBasemap = state.basemap = bmKey;
        renderBasemapButtons();
        redraw();
      }
    };
  }

  /* ── interactive map picker ───────────────────────────────────────────
   * Typing coordinates is what put a fence 5 km off: "13.4" is one decimal
   * place, which is 11 km of ground. This lets an admin drag, zoom and click
   * the exact spot instead, and always writes 6 decimal places (~0.1 m).
   *
   * Returns a handle with getCentre()/setCentre()/setRadius() so the form
   * fields and the map stay in step in both directions.
   */
  function createPicker(host, opts) {
    opts = opts || {};
    var st = {
      lat: opts.lat != null ? Number(opts.lat) : 20.5937,
      lng: opts.lng != null ? Number(opts.lng) : 78.9629,
      z: opts.zoom || (opts.lat != null ? 17 : 4),
      radius: Number(opts.radius) || 200,
      accuracy: null
    };
    var W = 0, H = 0, drag = null, moved = 0;

    host.innerHTML =
      '<div class="haa-map" style="position:relative;width:100%;height:' + (opts.height || 420) +
      'px;overflow:hidden;border:1px solid var(--haa-line);border-radius:10px;background:var(--haa-map-bg);' +
      'cursor:grab;touch-action:none;user-select:none">' +
      '<div class="haa-tiles" style="position:absolute;inset:0"></div>' +
      '<svg class="haa-ov" style="position:absolute;inset:0;pointer-events:none;overflow:visible"></svg>' +
      '<div class="haa-zoom" style="position:absolute;left:10px;top:10px;display:flex;' +
      'flex-direction:column;gap:4px;z-index:5">' +
      '<button type="button" data-zi style="width:30px;height:30px;border-radius:7px;border:1px solid var(--haa-in-line);' +
      'background:var(--haa-card);color:var(--haa-text);font-size:17px;font-weight:700;cursor:pointer;line-height:1">+</button>' +
      '<button type="button" data-zo style="width:30px;height:30px;border-radius:7px;border:1px solid var(--haa-in-line);' +
      'background:var(--haa-card);color:var(--haa-text);font-size:17px;font-weight:700;cursor:pointer;line-height:1">−</button>' +
      '</div>' +
      '<div class="haa-hint" style="position:absolute;left:50%;top:10px;transform:translateX(-50%);' +
      'background:rgba(15,23,42,.78);color:#fff;font-size:11px;padding:4px 10px;border-radius:20px;' +
      'pointer-events:none">Drag to pan · click to place the centre</div>' +
      '<div class="haa-picker-attrib" style="position:absolute;right:0;bottom:0;background:var(--haa-attrib);font-size:9px;' +
      'color:var(--haa-muted);padding:1px 5px;border-radius:5px 0 0 0"></div>' +
      '</div>' +
      '<div class="haa-read" style="font-size:12px;color:var(--haa-muted);margin-top:6px"></div>';

    var box = host.querySelector('.haa-map');
    var tileLayer = host.querySelector('.haa-tiles');
    var ov = host.querySelector('.haa-ov');
    var read = host.querySelector('.haa-read');
    var attribEl = host.querySelector('.haa-picker-attrib');

    function draw() {
      W = box.clientWidth; H = box.clientHeight;
      if (!W || !H) return;
      var currentTileUrl = getEffectiveTileUrl(opts.basemap);
      if (attribEl) attribEl.textContent = getEffectiveAttrib(opts.basemap);

      var originX = lngToWorldX(st.lng, st.z) - W / 2;
      var originY = latToWorldY(st.lat, st.z) - H / 2;
      var n = Math.pow(2, st.z), html = '';
      for (var tx = Math.floor(originX / TILE); tx <= Math.floor((originX + W) / TILE); tx++) {
        for (var ty = Math.floor(originY / TILE); ty <= Math.floor((originY + H) / TILE); ty++) {
          if (ty < 0 || ty >= n) continue;
          var wx = ((tx % n) + n) % n;
          html += '<img src="' + currentTileUrl.replace('{z}', st.z).replace('{x}', wx).replace('{y}', ty) +
            '" width="' + TILE + '" height="' + TILE + '" alt="" draggable="false" ' +
            'style="position:absolute;pointer-events:none;left:' +
            (tx * TILE - originX) + 'px;top:' + (ty * TILE - originY) + 'px">';
        }
      }
      tileLayer.innerHTML = html;

      var cx = W / 2, cy = H / 2;
      var rpx = st.radius / metersPerPixel(st.lat, st.z);
      var isDark = isDarkTheme();
      var s = '';
      if (st.accuracy) {
        var apx = st.accuracy / metersPerPixel(st.lat, st.z);
        s += '<circle cx="' + cx + '" cy="' + cy + '" r="' + apx + '" fill="rgba(37,99,235,.15)" ' +
          'stroke="#3b82f6" stroke-width="1.5" stroke-dasharray="4 3"/>';
      }
      s += '<circle cx="' + cx + '" cy="' + cy + '" r="' + rpx + '" fill="' + (isDark ? 'rgba(16,185,129,.22)' : 'rgba(15,157,88,.18)') + '" ' +
        'stroke="' + (isDark ? '#10b981' : '#0f9d58') + '" stroke-width="2.5"/>' +
        '<circle cx="' + cx + '" cy="' + cy + '" r="6" fill="' + (isDark ? '#10b981' : '#0f9d58') + '" stroke="#fff" stroke-width="2"/>';
      ov.innerHTML = s;

      read.innerHTML = '<strong>' + st.lat.toFixed(6) + ', ' + st.lng.toFixed(6) + '</strong>' +
        ' · zoom ' + st.z + ' · ' + st.radius + ' m radius' +
        (st.accuracy ? ' · GPS ±' + Math.round(st.accuracy) + ' m' : '');
      if (opts.onChange) opts.onChange(st.lat, st.lng);
    }

    box.addEventListener('mousedown', function (e) {
      drag = { x: e.clientX, y: e.clientY }; moved = 0; box.style.cursor = 'grabbing';
    });
    window.addEventListener('mousemove', function (e) {
      if (!drag) return;
      var dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      drag = { x: e.clientX, y: e.clientY };
      moved += Math.abs(dx) + Math.abs(dy);
      st.lng = worldXToLng(lngToWorldX(st.lng, st.z) - dx, st.z);
      st.lat = worldYToLat(latToWorldY(st.lat, st.z) - dy, st.z);
      draw();
    });
    window.addEventListener('mouseup', function () {
      if (drag) { drag = null; box.style.cursor = 'grab'; }
    });
    box.addEventListener('click', function (e) {
      if (moved > 4) return;                       // that was a pan, not a pick
      var r = box.getBoundingClientRect();
      st.lng = worldXToLng(lngToWorldX(st.lng, st.z) - W / 2 + (e.clientX - r.left), st.z);
      st.lat = worldYToLat(latToWorldY(st.lat, st.z) - H / 2 + (e.clientY - r.top), st.z);
      st.accuracy = null;                          // hand-placed, no GPS error to show
      draw();
    });
    box.addEventListener('wheel', function (e) {
      e.preventDefault();
      st.z = Math.max(2, Math.min(19, st.z + (e.deltaY < 0 ? 1 : -1)));
      draw();
    }, { passive: false });
    box.querySelector('[data-zi]').onclick = function (e) {
      e.stopPropagation(); st.z = Math.min(19, st.z + 1); draw();
    };
    box.querySelector('[data-zo]').onclick = function (e) {
      e.stopPropagation(); st.z = Math.max(2, st.z - 1); draw();
    };

    setTimeout(draw, 0);
    return {
      getCentre: function () { return { lat: st.lat, lng: st.lng }; },
      setCentre: function (lat, lng, zoom, accuracy) {
        if (isFinite(lat) && isFinite(lng)) { st.lat = Number(lat); st.lng = Number(lng); }
        if (zoom) st.z = zoom;
        st.accuracy = accuracy || null;
        draw();
      },
      setRadius: function (r) { st.radius = Number(r) || 0; draw(); },
      redraw: draw
    };
  }

  /* The panel is scoped to its overlay root (.haa-back) and painted from its
   * own token set, defined twice: once for light and once under
   * html[data-theme="dark"], which index.html always stamps before first paint.
   *
   * Scoping matters because the check-in page's sidecar
   * (hrms-attendance-actions.js) uses the same haa- prefix for its Work From
   * Home / Activity Log / Team Status cards. While both sheets were global they
   * fought over the same names in both directions, whichever <style> landed
   * last winning: .haa-tbl painted that page's tables solid #fff, and
   * .haa-head / .haa-title / .haa-empty pulled its grid and sticky-header rules
   * into this panel's chrome.
   *
   * Tokens matter because the panel used to hard-code a light palette and set
   * no `color` on its own surfaces. Text inside it therefore inherited the
   * app's, which in dark mode is near-white — so headings like "Add an office
   * location" rendered white-on-white and simply were not there. Every colour
   * below is a token, so the same rule serves both themes and nothing inherits
   * a colour from a surface it is not sitting on.
   *
   * The mount button lives OUTSIDE the overlay, so it takes the app's own
   * palette tokens rather than these. */
  function injectStyle() {
    if (document.getElementById('hrms-att-admin-css')) return;
    var s = document.createElement('style');
    s.id = 'hrms-att-admin-css';
    s.textContent = [
      /* ── light palette (the default) ─────────────────────────────────── */
      '.haa-back{',
      '--haa-surface:#ffffff;--haa-body:#f8fafc;--haa-card:#ffffff;--haa-alt:#f1f5f9;',
      '--haa-line:#e2e8f0;--haa-line2:#f1f5f9;',
      '--haa-text:#0f172a;--haa-text2:#334155;--haa-muted:#64748b;--haa-faint:#94a3b8;',
      '--haa-in-bg:#ffffff;--haa-in-line:#cbd5e1;',
      '--haa-ok-bg:#dcfce7;--haa-ok-fg:#166534;',
      '--haa-warn-bg:#fef3c7;--haa-warn-fg:#b45309;',
      '--haa-err-bg:#fee2e2;--haa-err-fg:#b91c1c;--haa-err-soft:#fef2f2;--haa-err-line:#fecaca;',
      '--haa-chip:#e2e8f0;--haa-link:#2563eb;--haa-scrim:rgba(15,23,42,.55);',
      '--haa-info-bg:#dbeafe;--haa-info-fg:#1e40af;',
      '--haa-accent:#4f46e5;',
      '--haa-map-bg:#f8fafc;--haa-map-filter:none;',
      '--haa-attrib:rgba(255,255,255,.88);',
      'color-scheme:light}',
      /* ── dark palette ────────────────────────────────────────────────── */
      'html[data-theme="dark"] .haa-back, html[data-theme-choice="dark"] .haa-back{',
      '--haa-surface:#111827;--haa-body:#0a0e1a;--haa-card:#131c2e;--haa-alt:#1a2235;',
      '--haa-line:rgba(255,255,255,.10);--haa-line2:rgba(255,255,255,.06);',
      '--haa-text:#e8edf7;--haa-text2:#c7d2e4;--haa-muted:#8a9bb8;--haa-faint:#6b7c99;',
      '--haa-in-bg:#0d1424;--haa-in-line:rgba(255,255,255,.16);',
      '--haa-ok-bg:rgba(34,211,165,.16);--haa-ok-fg:#22d3a5;',
      '--haa-warn-bg:rgba(247,201,79,.16);--haa-warn-fg:#f7c94f;',
      '--haa-err-bg:rgba(247,95,79,.16);--haa-err-fg:#f87171;',
      '--haa-err-soft:rgba(247,95,79,.10);--haa-err-line:rgba(247,95,79,.35);',
      '--haa-chip:rgba(148,163,184,.18);--haa-link:#7aa7ff;--haa-scrim:rgba(0,0,0,.62);',
      '--haa-info-bg:rgba(79,142,247,.18);--haa-info-fg:#8ab4ff;',
      '--haa-accent:#6366f1;',
      '--haa-map-bg:#0d1424;',
      '--haa-map-filter:invert(1) hue-rotate(180deg) brightness(.86) contrast(1.05);',
      '--haa-attrib:rgba(10,14,26,.88);',
      'color-scheme:dark}',
      /* ── mount button (outside the overlay: app tokens, not panel ones) ─ */
      '#' + BTN_ID + '{display:inline-flex;align-items:center;gap:6px;padding:8px 16px;border-radius:8px;',
      'border:1px solid var(--border2,#e5e7eb);background:var(--bg3,#fff);color:var(--text,#111);',
      'font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap}',
      '#' + BTN_ID + ':hover{background:#0f9d58;color:#fff;border-color:#0f9d58}',
      /* ── panel chrome ───────────────────────────────────────────────── */
      '.haa-back{position:fixed;inset:0;z-index:100001;background:var(--haa-scrim);display:flex;',
      "align-items:center;justify-content:center;padding:24px;font-family:'Segoe UI',Arial,sans-serif}",
      '.haa-back .haa-panel{background:var(--haa-surface);color:var(--haa-text);border-radius:14px;',
      'width:100%;max-width:940px;max-height:88vh;display:flex;flex-direction:column;overflow:hidden;',
      'box-shadow:0 24px 70px rgba(0,0,0,.3)}',
      '.haa-back .haa-head{padding:18px 24px;border-bottom:1px solid var(--haa-line);display:flex;',
      'align-items:center;gap:14px}',
      '.haa-back .haa-title{font-size:17px;font-weight:800;color:var(--haa-text);flex:1}',
      '.haa-back .haa-tabs{display:flex;gap:6px;padding:12px 24px 0}',
      '.haa-back .haa-tab{padding:7px 15px;border-radius:8px 8px 0 0;border:1px solid transparent;',
      'background:none;font-size:13px;font-weight:600;color:var(--haa-muted);cursor:pointer}',
      '.haa-back .haa-tab:hover{color:var(--haa-text)}',
      '.haa-back .haa-tab.on{background:var(--haa-alt);color:var(--haa-text);border-color:var(--haa-line);',
      'border-bottom-color:var(--haa-alt)}',
      '.haa-back .haa-body{padding:18px 24px 24px;overflow:auto;flex:1;background:var(--haa-body)}',
      /* ── tables ─────────────────────────────────────────────────────── */
      '.haa-back .haa-tbl{width:100%;border-collapse:collapse;background:var(--haa-card);',
      'border-radius:10px;overflow:hidden;border:1px solid var(--haa-line)}',
      '.haa-back .haa-tbl th{background:var(--haa-alt);font-size:11px;text-transform:uppercase;',
      'letter-spacing:.5px;color:var(--haa-muted);text-align:left;padding:9px 12px}',
      '.haa-back .haa-tbl td{padding:9px 12px;border-top:1px solid var(--haa-line2);font-size:13px;',
      'color:var(--haa-text2)}',
      '.haa-back #haa-asg-tbl tbody tr[data-assignment-row] td{transition:background-color .15s ease}',
      '.haa-back #haa-asg-tbl tbody tr[data-assignment-row]:hover td{background:var(--haa-alt)}',
      '.haa-back #haa-asg-tbl tbody tr[data-assignment-row]:hover td:first-child{box-shadow:inset 3px 0 0 var(--haa-accent)}',
      '.haa-back .haa-home-status-tbl tbody tr td,.haa-back .haa-arrangements-tbl tbody tr td{transition:background-color .15s ease}',
      '.haa-back .haa-home-status-tbl tbody tr:hover td,.haa-back .haa-arrangements-tbl tbody tr:hover td{background:var(--haa-alt)}',
      '.haa-back .haa-home-status-tbl tbody tr:hover td:first-child,.haa-back .haa-arrangements-tbl tbody tr:hover td:first-child{box-shadow:inset 3px 0 0 var(--haa-accent)}',
      '.haa-back .haa-fences-tbl:hover{box-shadow:0 10px 26px rgba(12,20,40,.14);',
      'border-color:color-mix(in srgb,var(--accent) 55%,var(--border2))}',
      '.haa-back .haa-fences-tbl tbody tr td{transition:background-color .15s ease}',
      '.haa-back .haa-fences-tbl tbody tr:hover td{background:var(--bg3,#f9fafb)}',
      '.haa-back .haa-fences-tbl tbody tr:hover td:first-child{box-shadow:inset 3px 0 0 var(--accent)}',
      '.haa-back #haa-asg-tbl{table-layout:fixed;min-width:980px}',
      '.haa-back #haa-asg-tbl td{vertical-align:middle}',
      '.haa-back #haa-asg-tbl tr.haa-asg-edit-row td{vertical-align:top}',
      '.haa-back #haa-asg-tbl .haa-asg-edit-in{height:40px}',
      '.haa-back #haa-asg-tbl .haa-asg-actions{display:flex;justify-content:flex-end;gap:6px;white-space:nowrap}',
      '.haa-back #haa-asg-tbl .haa-asg-actions .haa-btn{padding:6px 6px}',
      /* ── form controls ──────────────────────────────────────────────── */
      '.haa-back .haa-in{padding:8px 10px;border:1px solid var(--haa-in-line);border-radius:7px;',
      'font-size:13px;font-family:inherit;box-sizing:border-box;width:100%;',
      'background:var(--haa-in-bg);color:var(--haa-text)}',
      '.haa-back input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="file"]):not([type="color"]):not([type="range"]){',
      'transition:border-color .16s ease,box-shadow .16s ease,background-color .16s ease}',
      '.haa-back input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="file"]):not([type="color"]):not([type="range"]):hover:not(:focus):not(:disabled){',
      'border-color:color-mix(in srgb,var(--accent) 55%,var(--border2,#c1c3c5)) !important;',
      'box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 30%,transparent),',
      '0 10px 26px color-mix(in srgb,var(--accent) 28%,transparent) !important}',
      '.haa-back select.haa-in{transition:border-color .16s ease,box-shadow .16s ease,background-color .16s ease}',
      '.haa-back select.haa-in:hover:not(:focus):not(:disabled){',
      'border-color:color-mix(in srgb,var(--accent) 55%,var(--border2,#c1c3c5)) !important;',
      'box-shadow:0 0 0 2px color-mix(in srgb,var(--accent) 30%,transparent),',
      '0 10px 26px color-mix(in srgb,var(--accent) 28%,transparent) !important}',
      '.haa-back .haa-in::placeholder{color:var(--haa-faint)}',
      '.haa-back .haa-in:focus{outline:none;border-color:#0f9d58}',
      '.haa-back select.haa-in{cursor:pointer}',
      '.haa-back .haa-combo{position:relative}',
      '.haa-back .haa-combo-list{position:absolute;left:0;right:0;top:100%;margin-top:4px;max-height:240px;',
      'overflow-y:auto;background:var(--haa-surface);border:1px solid var(--haa-line);border-radius:8px;',
      'box-shadow:0 10px 28px rgba(0,0,0,.2);z-index:60;display:none}',
      '.haa-back .haa-combo-list.open{display:block}',
      '.haa-back .haa-combo-opt{padding:8px 10px;font-size:13px;color:var(--haa-text);cursor:pointer}',
      '.haa-back .haa-combo-opt:hover{background:var(--haa-alt)}',
      '.haa-back .haa-combo-opt[hidden]{display:none}',
      '.haa-back .haa-pager{display:flex;align-items:center;justify-content:space-between;gap:10px;',
      'flex-wrap:wrap;margin-top:10px;font-size:12.5px;color:var(--haa-muted)}',
      '.haa-back .haa-pager-sz{width:auto;padding:5px 8px}',
      '.haa-back .haa-pager-nav{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.haa-back .haa-pager-nav button{min-width:30px;height:28px;padding:0 9px;font-size:12.5px}',
      '.haa-back .haa-pager-nav button.on{background:var(--haa-accent,#4f46e5);color:#fff}',
      '.haa-back .haa-pager-gap{padding:0 2px;color:var(--haa-faint)}',
      /* ── buttons ────────────────────────────────────────────────────── */
      '.haa-back .haa-btn{padding:8px 16px;border-radius:8px;border:none;background:#0f9d58;color:#fff;',
      'font-size:13px;font-weight:700;cursor:pointer}',
      '.haa-back .haa-btn.sec{background:var(--haa-card);color:var(--haa-text2);',
      'border:1px solid var(--haa-line)}',
      '.haa-back .haa-btn.dgr{background:var(--haa-err-bg);color:var(--haa-err-fg)}',
      '.haa-back .haa-btn:disabled{opacity:.5;cursor:not-allowed}',
      /* ── cards + labels ─────────────────────────────────────────────── */
      '.haa-back .haa-card{background:var(--haa-card);border:1px solid var(--haa-line);',
      'border-radius:10px;padding:16px;margin-bottom:16px;color:var(--haa-text)}',
      '.haa-back .haa-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}',
      '.haa-back .haa-lbl{font-size:11px;font-weight:700;color:var(--haa-muted);text-transform:uppercase;',
      'letter-spacing:.4px;display:block;margin-bottom:4px}',
      '.haa-back .haa-empty{text-align:center;color:var(--haa-faint);padding:28px;font-size:13px}',
      '.haa-back .haa-pill{display:inline-block;padding:2px 9px;border-radius:20px;font-size:11px;',
      'font-weight:700}',
      '.haa-back .haa-home-status-tbl th:nth-child(2),.haa-back .haa-home-status-tbl td:nth-child(2){text-align:center}',
      '.haa-back .haa-home-status-tbl .haa-pill{display:inline-flex;align-items:center;justify-content:center;',
      'width:132px;box-sizing:border-box;text-align:center}',
      '.haa-back .haa-home-status-tbl td:nth-child(3){overflow-wrap:anywhere}',
      '.haa-back .haa-arrangements-tbl th:nth-child(2),.haa-back .haa-arrangements-tbl td:nth-child(2){text-align:center}',
      '.haa-back .haa-arrangements-tbl .haa-pill{display:inline-flex;align-items:center;justify-content:center;',
      'width:100px;box-sizing:border-box;text-align:center}',
      /* ── map & toolbar chrome ───────────────────────────────────────── */
      '.haa-back .haa-tiles, .haa-back .haa-map-tiles-layer{filter:var(--haa-map-filter)}',
      '.haa-back .haa-map-tiles-layer.no-filter{filter:none!important}',
      '.haa-back a{color:var(--haa-link)}',
      '.haa-back .haa-map-tbtn{padding:5px 12px;border-radius:6px;border:none;background:transparent;color:var(--haa-muted);font-size:12px;font-weight:700;cursor:pointer;transition:all .15s;}',
      '.haa-back .haa-map-tbtn.on{background:var(--haa-accent,#4f46e5);color:#fff;}',
      '.haa-back .haa-map-chip{padding:5px 12px;border-radius:20px;border:1px solid var(--haa-line);background:var(--haa-surface);color:var(--haa-muted);font-size:11px;font-weight:700;cursor:pointer;transition:all .15s;}',
      '.haa-back .haa-map-chip:hover{border-color:var(--haa-accent,#4f46e5);color:var(--haa-text);}',
      '.haa-back .haa-map-chip.on{background:var(--haa-accent,#4f46e5);border-color:var(--haa-accent,#4f46e5);color:#fff;}',
      '.haa-back .haa-map-search-in{padding:6px 12px 6px 30px;border:1px solid var(--haa-in-line);border-radius:8px;font-size:12px;background:var(--haa-in-bg);color:var(--haa-text);width:220px;outline:none;}',
      '.haa-back .haa-map-search-in:focus{border-color:var(--haa-accent,#4f46e5);box-shadow:0 0 0 2px rgba(79,70,229,0.2);}',
      '.haa-back .haa-map-cluster-bubble:hover{transform:translate(-50%,-50%) scale(1.12);}',
      '.haa-back .haa-map-emp-pin:hover{transform:translate(-50%,-50%) scale(1.18);z-index:35!important;}',
      '.haa-back .haa-absent-roster-panel{background:var(--haa-surface,#fff);color:var(--haa-text,#0f172a);}',
      '.haa-back #haa-absent-scroll-list::-webkit-scrollbar{width:6px;}',
      '.haa-back #haa-absent-scroll-list::-webkit-scrollbar-track{background:transparent;}',
      '.haa-back #haa-absent-scroll-list::-webkit-scrollbar-thumb{background:var(--haa-line,#cbd5e1);border-radius:4px;}',
      '.haa-back #haa-absent-scroll-list::-webkit-scrollbar-thumb:hover{background:var(--haa-muted,#64748b);}',
      '@keyframes haa-pop-in{from{opacity:0;transform:translate(-50%,-92%) scale(.95);}to{opacity:1;transform:translate(-50%,-100%) scale(1);}}',
      '@keyframes haa-pulse{0%{box-shadow:0 0 0 0 rgba(16,185,129,.7);}70%{box-shadow:0 0 0 10px rgba(16,185,129,0);}100%{box-shadow:0 0 0 0 rgba(16,185,129,0);}}',
      /* ── mobile responsiveness (<=600px) ───────────────────────────── */
      '@media(max-width:600px){'
        + '.haa-back{padding:6px!important;}'
        + '.haa-back .haa-panel{max-width:100%!important;max-height:95vh!important;border-radius:12px!important;}'
        + '.haa-back .haa-head{padding:12px 14px!important;gap:10px!important;}'
        + '.haa-back .haa-title{font-size:15px!important;line-height:1.25!important;}'
        + '.haa-back .haa-tabs{padding:10px 12px 0!important;flex-wrap:nowrap!important;overflow-x:auto!important;overflow-y:hidden!important;-webkit-overflow-scrolling:touch;scrollbar-width:none;}'
        + '.haa-back .haa-tabs::-webkit-scrollbar{display:none;}'
        + '.haa-back .haa-tab{flex:0 0 auto!important;white-space:nowrap!important;padding:7px 12px!important;}'
        + '.haa-back .haa-body{padding:14px 14px 18px!important;}'
        + '.haa-back .haa-grid{grid-template-columns:1fr!important;}'
        + '.haa-back .haa-card{padding:13px!important;}'
        + '#haa-live-map-container{height:300px!important;}'
        + '.haa-back .haa-map-toolbar,.haa-back .haa-map-btn-group,.haa-back .haa-map-filter-group{flex-wrap:wrap!important;}'
      + '}',
    ].join('');
    document.head.appendChild(s);
  }

  /* ── positioning ──────────────────────────────────────────────────────
   *
   * getCurrentPosition hands back the FIRST fix the device can produce, and
   * that is almost always the coarse one: WiFi/cell trilateration answers in
   * milliseconds, the GPS radio needs several seconds to lock and only ever
   * reports through watchPosition. enableHighAccuracy asks for the good fix,
   * it does not wait for it — so a one-shot call reliably places the pin at
   * whatever the network thinks, which for an office on a business ISP is
   * routinely the wrong suburb.
   *
   * So: watch, keep the tightest reading seen, and stop as soon as it is good
   * enough or the budget runs out. Callers get progress updates because the
   * pin visibly walking in is the honest way to spend those seconds.
   *
   * This cannot conjure a GPS radio. On a desktop the readings never improve
   * past the network fix, which is exactly why `accuracy` comes back with the
   * position instead of being swallowed — the caller shows it and lets a human
   * correct the pin rather than dropping a confident marker kilometres out.
   */
  var GEO_GOOD_ENOUGH_M = 20;      // a fix this tight is a street address; stop
  var GEO_MAX_WAIT_MS = 20000;     // ...but never hold someone longer than this

  function locateBest(onProgress) {
    return new Promise(function (resolve, reject) {
      if (!navigator.geolocation) return reject(new Error('no geolocation'));
      var best = null, id = null, timer = null, done = false;

      function stop() {
        if (id !== null) { navigator.geolocation.clearWatch(id); id = null; }
        if (timer) { clearTimeout(timer); timer = null; }
      }
      function settle() {
        if (done) return;
        done = true; stop();
        if (best) resolve(best); else reject(new Error('no fix'));
      }

      timer = setTimeout(settle, GEO_MAX_WAIT_MS);

      id = navigator.geolocation.watchPosition(
        function (p) {
          var acc = p.coords.accuracy;
          // Readings arrive out of order and a later one is often worse (the
          // network fix landing after a GPS sample). Only ever tighten.
          if (best && !(acc < best.accuracy)) return;
          best = {
            latitude: p.coords.latitude,
            longitude: p.coords.longitude,
            accuracy: acc
          };
          if (onProgress) { try { onProgress(best); } catch (_) {} }
          if (acc <= GEO_GOOD_ENOUGH_M) settle();
        },
        function (err) {
          // Mid-watch failures (a momentary POSITION_UNAVAILABLE) must not
          // throw away a fix already in hand — only give up with nothing.
          if (best) return;
          done = true; stop(); reject(err);
        },
        { enableHighAccuracy: true, timeout: GEO_MAX_WAIT_MS, maximumAge: 0 }
      );
    });
  }

  /* Framing a ±2 km reading at street level just shows a confidently wrong
   * spot, so the zoom follows the error rather than the other way round. */
  function zoomForAccuracy(acc) {
    return acc > 1000 ? 13 : acc > 300 ? 15 : acc > 80 ? 16 : 18;
  }

  /* ── data ────────────────────────────────────────────────────────────── */
  function loadAll() {
    state.busy = true;
    state.errors = {};
    render();
    // Each failure is remembered per tab. Swallowing them into [] made a 500 on
    // the reviews endpoint read as "Nothing waiting" — the queue looked healthy
    // and empty while real requests sat unseen.
    function grab(key, url) {
      return api(url).catch(function (e) {
        if (key !== 'mapFeed') {
          state.errors[key] = e.message || 'Could not load';
        }
        console.warn('[hrms-attendance-admin]', url, e);
        return key === 'mapFeed' ? { fences: state.fences || [], employees: [] } : [];
      });
    }
    return Promise.all([
      grab('fences', '/api/attendance/geofences'),
      grab('shifts', '/api/shifts'),
      grab('shifts', '/api/shift-assignments'),
      grab('reviews', '/api/attendance/location-reviews?status=Pending'),
      grab('arrangements', '/api/attendance/arrangements'),
      grab('roster', '/api/attendance/roster'),
      grab('homes', '/api/attendance/home-locations'),
      grab('homeChanges', '/api/attendance/home-locations/changes?status=Pending&kind=change'),
      grab('mapFeed', '/api/attendance/map-feed'),
      grab('departurePolicy', '/api/attendance/departure-policy'),
      grab('networks', '/api/attendance/networks')
    ]).then(function (r) {
      state.networks = (r[10] && Array.isArray(r[10].fences)) ? r[10] : null;
      state.fences = Array.isArray(r[0]) ? r[0] : [];
      state.shifts = Array.isArray(r[1]) ? r[1] : [];
      state.assignments = Array.isArray(r[2]) ? r[2] : [];
      state.reviews = Array.isArray(r[3]) ? r[3] : [];
      state.arrangements = Array.isArray(r[4]) ? r[4] : [];
      state.roster = Array.isArray(r[5]) ? r[5] : [];
      state.homes = Array.isArray(r[6]) ? r[6] : [];
      state.homeChanges = Array.isArray(r[7]) ? r[7] : [];
      state.mapFeed = (r[8] && Array.isArray(r[8].employees)) ? r[8] : { fences: state.fences, employees: [] };
      state.departurePolicy = (r[9] && typeof r[9].enabled === 'boolean') ? r[9] : (state.departurePolicy || { enabled: true, timeout_minutes: 10, warning_seconds: 10, warning_sound: true, recheckin_requires_approval: true });
      state.busy = false; render();
    });
  }

  function errorBanner(key) {
    var msg = state.errors && state.errors[key];
    if (!msg) return '';
    return '<div style="background:var(--haa-err-soft);border:1px solid var(--haa-err-line);color:var(--haa-err-fg);' +
      'border-radius:9px;padding:11px 14px;margin-bottom:14px;font-size:13px">' +
      '<strong>Could not load this list.</strong> ' + esc(msg) +
      ' — anything already submitted is still recorded; this is a display failure.' +
      '</div>';
  }

  /* ── tab: geofences ──────────────────────────────────────────────────── */
  function fencesHtml() {
    var rows = state.fences.map(function (f) {
      return '<tr><td>' + esc(f.name) +
        (f.networkCount > 0
          ? ' <span class="haa-pill" title="Check-ins from this office\'s network (' + f.networkCount + ' listed) are verified even when indoor GPS drifts" ' +
            'style="background:var(--haa-info-bg);color:var(--haa-info-fg);white-space:nowrap">&#128246; Wi-Fi verified</span>'
          : '') + '</td>' +
        '<td>' + esc(f.latitude) + ', ' + esc(f.longitude) + '</td>' +
        '<td>' + esc(f.radiusMeters || f.radius_meters || 0) + ' m</td>' +
        '<td><span class="haa-pill" style="background:' +
        ((f.isActive === false) ? 'var(--haa-err-bg);color:var(--haa-err-fg)' : 'var(--haa-ok-bg);color:var(--haa-ok-fg)') + '">' +
        ((f.isActive === false) ? 'Inactive' : 'Active') + '</span></td>' +
      '<td style="text-align:right"><button class="haa-btn" data-edit-fence="' + f.id + '" style="margin-right: 6px;">Edit</button><button class="haa-btn dgr" data-del-fence="' + f.id + '">Delete</button></td>'
    }).join('');
    return errorBanner('fences') +
      '<div class="haa-card"><div style="font-weight:700;margin-bottom:12px;font-size:14px;">Add an office location</div>' +
      '<div class="haa-grid" style="margin-bottom:12px">' +
      '<div><label class="haa-lbl">Name</label><input class="haa-in" id="haa-f-name" placeholder="Head Office"></div>' +
      '<div><label class="haa-lbl">Radius (m)</label><input class="haa-in" id="haa-f-rad" value="200" type="number" min="20" step="10"></div>' +
      '<div><label class="haa-lbl">Latitude</label><input class="haa-in" id="haa-f-lat" placeholder="click the map" ></div>' +
      '<div><label class="haa-lbl">Longitude</label><input class="haa-in" id="haa-f-lng" placeholder="click the map" ></div>' +
      '</div>' +
      '<div id="haa-picker"></div>' +
      '<div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
      '<button class="haa-btn" id="haa-f-add">' + (state.editingFenceId != null ? 'Update location' : 'Add location') + '</button>' +
      '<button class="haa-btn sec" id="haa-f-cancel" style="' + (state.editingFenceId != null ? '' : 'display:none;') + '">Cancel edit</button>' +
      '<button class="haa-btn sec" id="haa-f-here">Use my current position</button>' +
      '<span style="font-size:12px;color:var(--haa-muted);">Place the centre precisely — a coordinate rounded to one ' +
      'decimal place is 11&nbsp;km out.</span>' +
      '</div></div>' +
      (state.fences.length
        ? '<table class="haa-tbl haa-fences-tbl" style="margin-bottom:18px"><thead><tr><th>Name</th><th>Centre</th><th>Radius</th><th>Status</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>' +
          '<div style="display:flex;gap:16px;flex-wrap:wrap">' +
          state.fences.map(function (f) {
            return '<div>' + renderMap({
              lat: f.latitude, lng: f.longitude,
              radius: f.radiusMeters || f.radius_meters || 0,
              label: f.name, width: 300, height: 200
            }) + '</div>';
          }).join('') + '</div>'
        : '<div class="haa-empty">No office locations yet — geofencing stays off until you add one.</div>') +
      '<div style="margin-top:18px;font-size:13px;color:var(--haa-muted);">Auto check-out settings moved to the ' +
      '<a href="#" data-goto-tab="network" style="color:var(--haa-link);font-weight:600;">Auto Check-out &amp; Network</a> tab.</div>';
  }

  /* ── tab: auto check-out & office network ──────────────────────────────
     The departure policy card, plus the office Wi-Fi / IP whitelist
     (GET/PUT /api/attendance/networks — api/attendance_ext/networks.py).
     A request from a listed network counts as inside that location: check-in
     is verified without GPS and the auto check-out never fires there. */
  function networkTabHtml() {
    return departureCard() + networksCard();
  }

  function networksCard() {
    var n = state.networks;
    var head = '<div style="font-weight:700;font-size:14px;color:var(--haa-text);">Office networks (Wi-Fi / IP)</div>' +
      '<div style="font-size:12px;color:var(--haa-muted);max-width:720px;margin-top:2px;">Indoors, GPS can drift ' +
      '50–150 m, so people at their desks can look "outside the office". A check-in or location check that comes from ' +
      'one of the office\'s own networks counts as <b>inside that location</b>: it is verified without GPS, needs no ' +
      'off-site approval, and the automatic check-out never fires while the device is on that network. ' +
      'Work-from-home days are never verified by an office network.</div>';
    if (!n) {
      return '<div class="haa-card" id="haa-net-card" style="margin-top:20px;">' + head +
        '<div style="margin-top:12px;">' + (errorBanner('networks') ||
        '<div class="haa-empty">Office networks could not be loaded.</div>') + '</div></div>';
    }
    var pol = n.policy || {};
    var can = n.canManage !== false;
    var dis = can ? '' : ' disabled';
    var fences = n.fences || [];
    var ip = n.yourIp || '';
    var m = n.yourMatch;

    // Banner: the caller's address as the server sees it, and one click to add it.
    var banner = '<div style="background:var(--haa-info-bg);color:var(--haa-info-fg);border-radius:10px;padding:12px 14px;margin-top:14px;font-size:13px;">' +
      'Your current public IP as the server sees it: <b id="haa-net-myip" style="font-family:Consolas,monospace;font-size:14px;">' + esc(ip || 'unknown') + '</b>' +
      (m ? '<div style="margin-top:6px;">&#10003; This network is already listed for <b>' + esc(m.fence) + '</b>' +
           (m.label ? ' (' + esc(m.label) + ')' : '') + ' — your check-ins from here are verified.</div>' : '') +
      (n.yourIpPrivate ? '<div style="margin-top:6px;color:var(--haa-warn-fg);">This is a private / local address: you are ' +
           'probably on the same network as the server (or testing locally). Employees reaching a hosted server show the ' +
           'office\'s public IP instead.</div>' : '');
    if (ip && !m && can && fences.length) {
      var opts = fences.map(function (f) {
        return '<option value="' + f.id + '">' + esc(f.name) + (f.isActive === false ? ' (inactive)' : '') + '</option>';
      }).join('');
      banner += '<div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px;">' +
        (fences.length > 1 ? '<select class="haa-in" id="haa-net-mine-fence" style="width:auto;min-width:160px;flex:0 1 220px;">' + opts + '</select>' : '') +
        '<input class="haa-in" id="haa-net-mine-label" placeholder="Label, e.g. Main Wi-Fi" maxlength="60" style="flex:1 1 160px;min-width:140px;width:auto;">' +
        '<button class="haa-btn" id="haa-net-mine-add" data-fence="' + fences[0].id + '">Add this network to ' + esc(fences[0].name) + '</button>' +
        '</div>';
    }
    banner += '</div>';

    var warnings = (state.netWarnings || []).length
      ? '<div style="background:var(--haa-warn-bg);color:var(--haa-warn-fg);border-radius:9px;padding:10px 14px;margin-top:12px;font-size:12.5px;">' +
        state.netWarnings.map(function (w) { return '<div>&#9888; ' + esc(w) + '</div>'; }).join('') + '</div>'
      : '';

    var lists = fences.length ? fences.map(function (f) {
      var rows = (f.networks || []).map(function (x) {
        return '<tr><td style="font-family:Consolas,monospace;word-break:break-all;">' + esc(x.cidr) + '</td>' +
          '<td>' + (esc(x.label) || '<span style="color:var(--haa-faint)">—</span>') +
          (x['private'] ? ' <span class="haa-pill" title="Private address: only seen when the server is on the office LAN" ' +
            'style="background:var(--haa-warn-bg);color:var(--haa-warn-fg)">private</span>' : '') + '</td>' +
          '<td style="text-align:right">' + (can ? '<button class="haa-btn dgr" data-net-del="' + f.id + '" data-cidr="' + esc(x.cidr) + '">Remove</button>' : '') + '</td></tr>';
      }).join('');
      return '<div style="margin-top:14px;border:1px solid var(--haa-line);border-radius:10px;padding:12px;background:var(--haa-card);">' +
        '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-weight:700;font-size:13.5px;color:var(--haa-text);">' + esc(f.name) +
        (f.isActive === false ? ' <span class="haa-pill" style="background:var(--haa-err-bg);color:var(--haa-err-fg)">Inactive — not used</span>' : '') +
        ((f.networks || []).length ? ' <span class="haa-pill" style="background:var(--haa-info-bg);color:var(--haa-info-fg)">&#128246; Wi-Fi verified</span>' : '') +
        '</div>' +
        ((f.networks || []).length
          ? '<div style="overflow-x:auto;margin-top:8px;"><table class="haa-tbl"><thead><tr><th>Network (CIDR)</th><th>Label</th><th></th></tr></thead><tbody>' + rows + '</tbody></table></div>'
          : '<div style="font-size:12.5px;color:var(--haa-muted);margin-top:6px;">No networks yet — check-ins here are verified by GPS only.</div>') +
        (can ? '<div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px;">' +
          '<input class="haa-in" data-net-cidr="' + f.id + '" placeholder="203.0.113.10 or 203.0.113.0/28" style="flex:2 1 200px;min-width:160px;width:auto;">' +
          '<input class="haa-in" data-net-label="' + f.id + '" placeholder="Label (optional)" maxlength="60" style="flex:1 1 140px;min-width:120px;width:auto;">' +
          '<button class="haa-btn sec" data-net-add="' + f.id + '">Add network</button></div>' : '') +
        '</div>';
    }).join('') : '<div class="haa-empty" style="margin-top:12px;">Add an office location first (Office Locations tab).</div>';

    var settings = '<div style="margin-top:18px;border-top:1px solid var(--haa-line);padding-top:14px;">' +
      '<div style="font-weight:700;font-size:13.5px;color:var(--haa-text);">Network settings</div>' +
      '<label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;font-size:13px;margin-top:10px;">' +
      '<input type="checkbox" id="haa-net-enabled"' + (pol.enabled !== false ? ' checked' : '') + dis + ' style="width:16px;height:16px;margin-top:2px;cursor:pointer;">' +
      '<span><b style="font-weight:600;">Verify attendance by office network</b><br><span style="font-size:12px;color:var(--haa-muted);">' +
      'Off: the lists above are kept but ignored, and only GPS decides.</span></span></label>' +
      '<label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;font-size:13px;margin-top:10px;">' +
      '<input type="checkbox" id="haa-net-xff"' + (pol.trustForwardedFor ? ' checked' : '') + dis + ' style="width:16px;height:16px;margin-top:2px;cursor:pointer;">' +
      '<span><b style="font-weight:600;">The server sits behind a reverse proxy / CDN — trust X-Forwarded-For</b><br>' +
      '<span style="font-size:12px;color:var(--haa-err-fg);">Leave this OFF unless a proxy you control (e.g. Cloudflare, a load balancer) is in front of the app. ' +
      'X-Forwarded-For is an ordinary header any browser or script can set: trusting it without such a proxy lets anyone ' +
      'check in "from the office" from home. On a standard cPanel host it must stay off.</span></span></label>' +
      '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px;font-size:13px;">' +
      '<label class="haa-lbl" for="haa-net-proxies" style="margin:0;">Trusted proxies in front of the app</label>' +
      '<input class="haa-in" id="haa-net-proxies" type="number" min="1" max="5" step="1" value="' + esc(pol.proxyCount || 1) + '"' + dis + ' style="width:80px;">' +
      '<span style="font-size:12px;color:var(--haa-muted);">Only used when the option above is on: the client address is the entry the last of these proxies appended.</span></div>' +
      (n.forwardedFor ? '<div style="font-size:12px;color:var(--haa-muted);margin-top:8px;">This request arrived with X-Forwarded-For: <code>' + esc(n.forwardedFor) +
        '</code> (connection from <code>' + esc(n.remoteAddr) + '</code>).</div>' : '') +
      '<div id="haa-net-err" style="color:var(--haa-err-fg);font-size:12px;min-height:16px;margin-top:8px;"></div>' +
      (can ? '<div style="display:flex;justify-content:flex-end;"><button class="haa-btn" id="haa-net-save">Save network settings</button></div>' : '') +
      '</div>';

    var help = '<details style="margin-top:14px;font-size:12.5px;color:var(--haa-text2);">' +
      '<summary style="cursor:pointer;font-weight:600;">Which address do I add?</summary>' +
      '<ul style="margin:8px 0 0 18px;padding:0;line-height:1.6;">' +
      '<li>The server sees the office\'s <b>public</b> IP — the address of your internet connection — not the 192.168.x.x / 10.x.x.x addresses devices have on the Wi-Fi.</li>' +
      '<li>Easiest: open this page on a computer connected to the office Wi-Fi and use <b>Add this network</b> above.</li>' +
      '<li>Ask your ISP or IT team for the office\'s <b>static</b> IP. A dynamic IP changes (often daily or on router restart); when it does, office check-ins fall back to GPS until you update it here.</li>' +
      '<li>Several lines or a second ISP? Add each address. A small block from your ISP can be entered as a range (e.g. /29). Ranges wider than /16 (IPv4) or /48 (IPv6) are refused — they would cover other customers\' homes.</li>' +
      '<li>Guest Wi-Fi on the same connection counts too — keep it on a separate line if visitors\' devices should not verify.</li>' +
      '</ul></details>';

    var audit = (n.audit || []).length
      ? '<details style="margin-top:10px;font-size:12px;color:var(--haa-muted);"><summary style="cursor:pointer;">Recent changes</summary>' +
        n.audit.slice(0, 10).map(function (a) {
          return '<div style="margin-top:4px;">' + esc(a.at) + ' — ' + esc(a.by || '?') + (a.fence ? ' · ' + esc(a.fence) : '') + ': ' + esc(a.detail) + '</div>';
        }).join('') + '</details>'
      : '';

    return '<div class="haa-card" id="haa-net-card" style="margin-top:20px;border-top:2px solid var(--haa-accent,#4f46e5);">' +
      head + banner + warnings + lists + settings + help + audit + '</div>';
  }

  /* PUT /api/attendance/networks, then refresh the tab from the reply. */
  function saveNetworks(payload, btn, okMsg) {
    var label = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    return api('/api/attendance/networks', { method: 'PUT', body: JSON.stringify(payload) })
      .then(function (d) {
        state.networks = d;
        state.netWarnings = (d && d.warnings) || [];
        // Keep the Office Locations chips in step without a reload.
        (d.fences || []).forEach(function (nf) {
          state.fences.forEach(function (f) { if (f.id === nf.id) f.networkCount = (nf.networks || []).length; });
        });
        toast(okMsg || 'Saved');
        render();
      })
      .catch(function (e) {
        if (btn) { btn.disabled = false; btn.textContent = label; }
        var errEl = document.getElementById('haa-net-err');
        if (errEl) errEl.textContent = e.message;
        toast(e.message, true);
      });
  }

  function netFence(id) {
    var list = (state.networks && state.networks.fences) || [];
    for (var i = 0; i < list.length; i++) if (String(list[i].id) === String(id)) return list[i];
    return null;
  }

  function wireNetworks(body) {
    var mineBtn = body.querySelector('#haa-net-mine-add');
    var mineSel = body.querySelector('#haa-net-mine-fence');
    if (mineSel && mineBtn) {
      mineSel.onchange = function () {
        var f = netFence(mineSel.value);
        mineBtn.setAttribute('data-fence', mineSel.value);
        mineBtn.textContent = 'Add this network to ' + (f ? f.name : 'this location');
      };
    }
    if (mineBtn) {
      mineBtn.onclick = function () {
        var f = netFence(mineBtn.getAttribute('data-fence'));
        if (!f || !state.networks.yourIp) return;
        var lbl = String((body.querySelector('#haa-net-mine-label') || {}).value || '').trim();
        var list = (f.networks || []).map(function (x) { return { cidr: x.cidr, label: x.label }; });
        list.push({ cidr: state.networks.yourIp, label: lbl });
        saveNetworks({ fences: [{ id: f.id, networks: list }] }, mineBtn, 'Network added to ' + f.name);
      };
    }
    var adds = body.querySelectorAll('[data-net-add]');
    for (var i = 0; i < adds.length; i++) {
      (function (b) {
        b.onclick = function () {
          var id = b.getAttribute('data-net-add'), f = netFence(id);
          var cidrEl = body.querySelector('[data-net-cidr="' + id + '"]');
          var lblEl = body.querySelector('[data-net-label="' + id + '"]');
          var cidr = String(cidrEl && cidrEl.value || '').trim();
          var errEl = body.querySelector('#haa-net-err');
          if (!cidr) { if (errEl) errEl.textContent = 'Enter an IP address or CIDR range for ' + (f ? f.name : 'this location') + '.'; if (cidrEl) cidrEl.focus(); return; }
          var list = ((f && f.networks) || []).map(function (x) { return { cidr: x.cidr, label: x.label }; });
          list.push({ cidr: cidr, label: String(lblEl && lblEl.value || '').trim() });
          saveNetworks({ fences: [{ id: Number(id), networks: list }] }, b, 'Network added to ' + (f ? f.name : 'location'));
        };
      })(adds[i]);
    }
    var dels = body.querySelectorAll('[data-net-del]');
    for (var j = 0; j < dels.length; j++) {
      (function (b) {
        b.onclick = function () {
          var id = b.getAttribute('data-net-del'), cidr = b.getAttribute('data-cidr'), f = netFence(id);
          if (!f || !window.confirm('Remove ' + cidr + ' from ' + f.name + '? Check-ins from it will be verified by GPS only.')) return;
          var list = (f.networks || []).filter(function (x) { return x.cidr !== cidr; })
            .map(function (x) { return { cidr: x.cidr, label: x.label }; });
          saveNetworks({ fences: [{ id: f.id, networks: list }] }, b, 'Network removed');
        };
      })(dels[j]);
    }
    var save = body.querySelector('#haa-net-save');
    if (save) {
      save.onclick = function () {
        var raw = String(body.querySelector('#haa-net-proxies').value || '').trim();
        var errEl = body.querySelector('#haa-net-err');
        if (!/^\d+$/.test(raw) || Number(raw) < 1 || Number(raw) > 5) { errEl.textContent = 'Trusted proxies: a whole number from 1 to 5.'; return; }
        var xff = !!body.querySelector('#haa-net-xff').checked;
        if (xff && !(state.networks.policy || {}).trustForwardedFor &&
            !window.confirm('Only trust X-Forwarded-For if a proxy you control sits in front of the app. Otherwise anyone can fake being on the office network. Continue?')) return;
        errEl.textContent = '';
        saveNetworks({ policy: { enabled: !!body.querySelector('#haa-net-enabled').checked, trustForwardedFor: xff,
                                 proxyCount: Number(raw) } }, save, 'Network settings saved');
      };
    }
  }

  /* Auto check-out on leaving the office geofence (GET/POST
     /api/attendance/departure-policy; the server validates every value). */
  function departureCard() {
    var p = state.departurePolicy || {};
    function chk(id, on, label, hint) {
      return '<label style="display:flex;align-items:flex-start;gap:10px;cursor:pointer;font-size:13px;margin-top:10px;">' +
        '<input type="checkbox" id="' + id + '"' + (on ? ' checked' : '') + ' style="width:16px;height:16px;margin-top:2px;cursor:pointer;">' +
        '<span><b style="font-weight:600;">' + label + '</b>' +
        (hint ? '<br><span style="font-size:12px;color:var(--haa-muted,#64748b);">' + hint + '</span>' : '') + '</span></label>';
    }
    return '<div class="haa-card" id="haa-dep-card" style="margin-top:20px;border-top:2px solid var(--haa-accent,#4f46e5);">' +
      '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:6px;">' +
      '<div><div style="font-weight:700;font-size:14px;color:var(--haa-text,#0f172a);">Auto check-out on leaving the office</div>' +
      '<div style="font-size:12px;color:var(--haa-muted,#64748b);max-width:640px;">An employee checked in at the office who stays ' +
      'outside every office fence for the set time sees a warning with a countdown and a sound; still outside when it ends, ' +
      'they are checked out. Their hours end when they left. Only precise, unbroken readings count, and only while the HRMS ' +
      'page is open. Off-site and work-from-home days are never checked out. A forgotten check-out is never closed ' +
      'automatically — it is flagged for regularization.</div></div>' +
      '<label style="display:inline-flex;align-items:center;gap:8px;cursor:pointer;font-weight:600;font-size:13px;">' +
      '<input type="checkbox" id="haa-dep-enabled"' + (p.enabled !== false ? ' checked' : '') + ' style="width:16px;height:16px;cursor:pointer;">' +
      '<span>Enabled</span></label></div>' +
      '<div class="haa-grid" style="grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;margin-top:10px;">' +
      '<div><label class="haa-lbl" for="haa-dep-timeout">Minutes outside before the warning</label>' +
      '<input class="haa-in" id="haa-dep-timeout" type="number" min="1" max="240" step="1" value="' + (p.timeout_minutes || 10) + '">' +
      '<div style="font-size:11px;color:var(--haa-muted,#64748b);margin-top:3px;">Continuous time outside the fence (1–240).</div></div>' +
      '<div><label class="haa-lbl" for="haa-dep-warn">Warning countdown (seconds)</label>' +
      '<input class="haa-in" id="haa-dep-warn" type="number" min="5" max="120" step="1" value="' + (p.warning_seconds || 10) + '">' +
      '<div style="font-size:11px;color:var(--haa-muted,#64748b);margin-top:3px;">Time to get back inside before the check-out (5–120).</div></div>' +
      '</div>' +
      chk('haa-dep-sound', p.warning_sound !== false, 'Play a warning sound',
          'Browsers allow sound only after the employee has clicked somewhere on the page; otherwise the warning flashes and vibrates.') +
      chk('haa-dep-recheck', p.recheckin_requires_approval !== false, 'Checking in again the same day needs the manager\'s approval',
          'The employee gives a reason; the time counts only once their manager (or HR) approves it in My Team.') +
      '<div id="haa-dep-err" style="color:#dc2626;font-size:12px;min-height:16px;margin-top:8px;"></div>' +
      '<div style="display:flex;align-items:center;justify-content:flex-end;">' +
      '<button class="haa-btn" id="haa-dep-save">Save departure policy</button></div>' +
      '</div>';
  }

  /* ── tab: shifts ─────────────────────────────────────────────────────── */
  var SHIFT_TIMEZONES = [
    ['IST', 'IST — India'],
    ['ET', 'ET — US Eastern'],
    ['CT', 'CT — US Central'],
    ['MT', 'MT — US Mountain'],
    ['PT', 'PT — US Pacific']
  ];
  var TZ_OFFSET_HOURS = { IST: 5.5, ET: -5, CT: -6, MT: -7, PT: -8 };

  /* Shift times are authored in IST. Converts a start/end pair into the
   * employee's assigned zone (standard, non-DST offsets) and reports how many
   * calendar days later the shift ends there, so night-shift-style crossings
   * introduced purely by the timezone shift still get the "(next day)" tag. */
  function convertShiftTiming(startTime, endTime, isNightShift, tz) {
    var deltaMin = Math.round(((TZ_OFFSET_HOURS[tz] != null ? TZ_OFFSET_HOURS[tz] : TZ_OFFSET_HOURS.IST) - TZ_OFFSET_HOURS.IST) * 60);
    function toMinutes(t) {
      var parts = String(t || '').split(':');
      return (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
    }
    function fmt(totalMin) {
      var m = ((totalMin % 1440) + 1440) % 1440;
      var h = Math.floor(m / 60), mm = m % 60;
      return (h < 10 ? '0' : '') + h + ':' + (mm < 10 ? '0' : '') + mm;
    }
    var startMin = toMinutes(startTime);
    var endMinRaw = toMinutes(endTime);
    var endMin = (isNightShift || endMinRaw <= startMin) ? endMinRaw + 1440 : endMinRaw;
    var startTotal = startMin + deltaMin;
    var endTotal = endMin + deltaMin;
    var dayDiff = Math.floor(endTotal / 1440) - Math.floor(startTotal / 1440);
    return { start: fmt(startTotal), end: fmt(endTotal), dayDiff: dayDiff };
  }

  function shiftsHtml() {
    var rows = state.shifts.map(function (s) {
      var st = String(s.startTime || s.start_time || '').slice(0, 5);
      var en = String(s.endTime || s.end_time || '').slice(0, 5);
      var night = !!(s.isNightShift != null ? s.isNightShift : s.is_night_shift);
      var crosses = st && en && en <= st;   // e.g. 18:00 – 03:00
      return '<tr><td>' + esc(s.name) + '</td>' +
        '<td>' + esc(st) + ' – ' + esc(en) + (night ? ' <span style="font-size:11px;color:var(--haa-faint)">(next day)</span>' : '') +
        (crosses && !night ? '<div style="font-size:11px;color:var(--haa-warn-fg);margin-top:2px">⚠ Ends after midnight — tick Night shift</div>' : '') + '</td>' +
        '<td><label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12.5px" title="Ends the next day: check-out after midnight closes this session">' +
        '<input type="checkbox" data-night-shift="' + s.id + '"' + (night ? ' checked' : '') + '> Night shift</label></td>' +
        '<td>' + esc(s.graceMinutes != null ? s.graceMinutes : s.grace_minutes) + ' min</td>' +
        '<td>' + Math.round((s.overtimeAfterMinutes != null ? s.overtimeAfterMinutes : s.overtime_after_minutes || 540) / 60) + ' h</td>' +
        '<td style="text-align:right"><button class="haa-btn" data-edit-shift="' + s.id + '">Edit</button> <button class="haa-btn dgr" data-del-shift="' + s.id + '" style="margin-left:6px">Delete</button></td></tr>';
    }).join('');
    var opts = state.shifts.map(function (s) {
      return '<option value="' + s.id + '">' + esc(s.name) + '</option>';
    }).join('');
    var todayIso = new Date().toISOString().slice(0, 10);
    var nameOf = {};
    state.roster.forEach(function (u) { nameOf[u.email] = u.name; });
    var shiftOf = {};
    var sorted = state.assignments.slice().sort(function (x, y) {
      return (x.email || '').localeCompare(y.email || '') ||
        String(y.effectiveFrom || y.effective_from || '').localeCompare(String(x.effectiveFrom || x.effective_from || ''));
    });
    var asg = sorted.map(function (a) {
      var sh = state.shifts.filter(function (s) { return s.id === (a.shiftId || a.shift); })[0];
      var from = a.effectiveFrom || a.effective_from || '', to = a.effectiveTo || a.effective_to || '';
      var status = from > todayIso ? '<span class="haa-pill" style="background:var(--haa-info-bg);color:var(--haa-info-fg)">Upcoming</span>'
        : (!to || to >= todayIso) ? '<span class="haa-pill" style="background:var(--haa-ok-bg,#dcfce7);color:var(--haa-ok-fg,#166534)">Current</span>'
        : '<span class="haa-pill" style="background:var(--haa-chip);color:var(--haa-text2)">Ended</span>';
      var employeeName = nameOf[a.email] || a.email;
      if ((!to || to >= todayIso) && from <= todayIso) shiftOf[a.email] = sh ? sh.name : (a.shiftName || '');
      var editing = String(state.editingAssignmentId) === String(a.id);
      var timing = '—';
      if (sh) {
        var tSt = String(sh.startTime || sh.start_time || '').slice(0, 5);
        var tEn = String(sh.endTime || sh.end_time || '').slice(0, 5);
        var tNight = !!(sh.isNightShift != null ? sh.isNightShift : sh.is_night_shift);
        var tz = String(a.timezone || 'IST').toUpperCase();
        if (tSt || tEn) {
          var conv = convertShiftTiming(tSt, tEn, tNight, tz);
          timing = esc(conv.start) + ' – ' + esc(conv.end) + ' ' + esc(tz) +
            (conv.dayDiff >= 1 ? ' <span style="font-size:11px;color:var(--haa-faint)">(next day)</span>' : '');
        }
      }
      if (editing) {
        var inlineShiftOptions = state.shifts.map(function (shift) {
          return '<option value="' + shift.id + '"' + (String(shift.id) === String(a.shiftId || a.shift) ? ' selected' : '') + '>' + esc(shift.name) + '</option>';
        }).join('');
        var inlineTimezoneOptions = SHIFT_TIMEZONES.map(function (tz) {
          return '<option value="' + tz[0] + '"' + (String(tz[0]) === String(a.timezone || 'IST') ? ' selected' : '') + '>' + esc(tz[1]) + '</option>';
        }).join('');
        return '<tr class="haa-asg-edit-row" data-assignment-row="' + a.id + '" data-search="' + esc(((employeeName || '') + ' ' + (a.email || '')).toLowerCase()) + '">' +
          '<td><input class="haa-in haa-asg-edit-in" data-inline-asg-name="' + a.id + '" value="' + esc(employeeName) + '">' + (nameOf[a.email] ? '<div style="font-size:11px;color:var(--haa-faint)">' + esc(a.email) + '</div>' : '') + ' ' + status + '</td>' +
          '<td><select class="haa-in haa-asg-edit-in" data-inline-asg-shift="' + a.id + '">' + inlineShiftOptions + '</select></td>' +
          '<td><select class="haa-in haa-asg-edit-in" data-inline-asg-tz="' + a.id + '">' + inlineTimezoneOptions + '</select><div style="font-size:11px;color:var(--haa-faint);margin-top:4px">' + timing + '</div></td>' +
          '<td><input class="haa-in haa-asg-edit-in" type="date" data-inline-asg-from="' + a.id + '" value="' + esc(from) + '"></td>' +
          '<td><input class="haa-in haa-asg-edit-in" type="date" data-inline-asg-to="' + a.id + '" value="' + esc(to) + '"></td>' +
          '<td><div class="haa-asg-actions"><button class="haa-btn" data-save-asg="' + a.id + '">Save</button><button class="haa-btn sec" data-cancel-asg="' + a.id + '">Cancel</button></div></td>' +
          '</tr>';
      }
      return '<tr data-assignment-row="' + a.id + '" data-search="' + esc(((employeeName || '') + ' ' + (a.email || '')).toLowerCase()) + '">' +
        '<td>' + esc(employeeName) + (nameOf[a.email] ? '<div style="font-size:11px;color:var(--haa-faint)">' + esc(a.email) + '</div>' : '') + ' ' + status + '</td><td>' + esc(sh ? sh.name : (a.shiftName || '—')) + '</td>' +
        '<td>' + timing + '</td>' +
        '<td>' + esc(a.effectiveFrom || a.effective_from || '') + '</td>' +
        '<td>' + esc(a.effectiveTo || a.effective_to || 'open-ended') + '</td>' +
        '<td style="text-align:right"><div style="display:inline-flex;gap:8px;align-items:center"><button class="haa-btn" data-edit-asg="' + a.id + '">Edit</button><button class="haa-btn dgr" data-del-asg="' + a.id + '">Remove</button></div></td>'
    }).join('');
    return errorBanner('shifts') +
      '<div class="haa-card"><div style="font-weight:700;margin-bottom:12px;font-size:14px;">Create a shift</div>' +
      '<div class="haa-grid">' +
      '<div><label class="haa-lbl">Name</label><input class="haa-in" id="haa-s-name" placeholder="Morning Shift"></div>' +
      '<div><label class="haa-lbl">Start</label><input class="haa-in" id="haa-s-start" type="time" value="09:00"></div>' +
      '<div><label class="haa-lbl">End</label><input class="haa-in" id="haa-s-end" type="time" value="18:00"></div>' +
      '<div><label class="haa-lbl">Grace (min)</label><input class="haa-in" id="haa-s-grace" type="number" min="0" max="240" step="1" value="15"></div>' +
      '<div><label class="haa-lbl">Overtime after (h)</label><input class="haa-in" id="haa-s-ot" value="9"></div>' +
      '</div>' +
      '<label style="display:flex;align-items:center;gap:8px;margin-top:12px;font-size:13px;cursor:pointer">' +
      '<input type="checkbox" id="haa-s-night"> <span><b>Night shift</b> — ends the next day (e.g. 18:00 – 03:00). ' +
      '<span style="color:var(--haa-faint)">Ticked automatically when the end time is earlier than the start.</span></span></label>' +
      '<div style="margin-top:12px"><button class="haa-btn" id="haa-s-add">Create shift</button></div></div>' +
      (state.shifts.length
        ? '<table class="haa-tbl"><thead><tr><th>Shift</th><th>Timing</th><th>Night shift</th><th>Grace</th><th>OT after</th><th></th></tr></thead><tbody>' + rows + '</tbody></table>'
        : '<div class="haa-empty">No shifts defined — everyone falls back to General Shift (09:00–18:00).</div>') +
      '<div class="haa-card" style="margin-top:18px"><div style="font-weight:700;margin-bottom:12px;font-size:14px;">Assign a shift</div>' +
      '<div class="haa-grid">' +
      '<div><label class="haa-lbl">Employee</label>' + rosterCombobox('haa-a-email', shiftOf) + '</div>' +
      '<div><label class="haa-lbl">Shift</label><select class="haa-in" id="haa-a-shift">' + opts + '</select></div>' +
      '<div><label class="haa-lbl">Time zone</label><select class="haa-in" id="haa-a-tz">' +
      SHIFT_TIMEZONES.map(function (tz) { return '<option value="' + tz[0] + '">' + esc(tz[1]) + '</option>'; }).join('') +
      '</select></div>' +
      '<div><label class="haa-lbl">Effective from</label><input class="haa-in" id="haa-a-from" type="date"></div>' +
      '<div><label class="haa-lbl">Until (optional)</label><input class="haa-in" id="haa-a-to" type="date"></div>' +
      '</div><div style="margin-top:12px;display:flex;gap:8px;align-items:center"><button class="haa-btn" id="haa-a-add"' +
      (state.shifts.length ? '' : ' disabled') + '>Assign</button></div></div>' +
      (state.assignments.length
        ? '<input class="haa-in" id="haa-asg-search" type="text" placeholder="Search employee…" ' +
          'autocomplete="off" style="max-width:280px;margin-bottom:10px" value="' + esc(state.asgSearch || '') + '">' +
          '<table class="haa-tbl" id="haa-asg-tbl"><colgroup><col><col><col><col><col><col></colgroup><thead><tr><th>Employee</th><th>Shift</th><th>Timing</th><th>From</th><th>Until</th><th></th></tr></thead><tbody>' +
          asg + '<tr id="haa-asg-empty-row" style="display:none"><td colspan="6" class="haa-empty"></td></tr>' +
          '</tbody></table>' +
          '<div id="haa-asg-pager"></div>'
        : '<div class="haa-empty">No individual assignments — everyone is on the default shift.</div>');
  }

  /* ── tab: work arrangements ──────────────────────────────────────────
   *
   * Where each person works: onsite, hybrid, or fully remote. This is the
   * control the geofence ultimately rests on — a 'remote' arrangement exempts
   * every check-in from it — so the form is deliberately explicit about what
   * each choice means rather than presenting three interchangeable words.
   *
   * Changes are effective-dated on the server: saving does not overwrite the
   * previous arrangement, it closes it and opens a new one. The form says so,
   * because "from when" looks like a formality until someone backdates a
   * change and wonders why last month's reports did not move.
   */
  var WEEKDAYS = [['0', 'Mon'], ['1', 'Tue'], ['2', 'Wed'], ['3', 'Thu'],
                  ['4', 'Fri'], ['5', 'Sat'], ['6', 'Sun']];

  function describeArrangement(a) {
    if (!a) return '<span style="color:var(--haa-faint)">Not set</span>';
    if (a.arrangement === 'remote') return 'Any day, anywhere';
    if (a.arrangement === 'onsite') return 'Office only';
    var days = (a.remoteWeekdays || []);
    if (days.length) {
      return 'Remote on ' + days.map(function (d) { return WEEKDAYS[d][1]; }).join(', ');
    }
    if (a.remoteDaysPerWeek > 0) {
      return a.remoteDaysPerWeek + ' remote day' +
        (a.remoteDaysPerWeek === 1 ? '' : 's') + ' a week, employee picks';
    }
    // The API refuses to create this, but a row predating that check, or one
    // written directly to the table, would otherwise render as a blank cell.
    return '<span style="color:var(--haa-warn-fg)">Hybrid with no remote days allocated</span>';
  }

  function arrangementPill(kind) {
    var c = kind === 'remote' ? 'var(--haa-info-bg);color:var(--haa-info-fg)'
      : kind === 'hybrid' ? 'var(--haa-warn-bg);color:var(--haa-warn-fg)'
      : 'var(--haa-chip);color:var(--haa-text2)';
    return '<span class="haa-pill" style="background:' + c + '">' +
      esc((kind || 'onsite').charAt(0).toUpperCase() + (kind || 'onsite').slice(1)) + '</span>';
  }

  /* The employee field.
   *
   * A dropdown, because typing an email is how an arrangement gets attached to
   * a typo: the API keys on the email string, so "ravi@evrsoft.com" creates a
   * perfectly valid arrangement for a person who does not exist, and the check
   * -in gate goes on refusing the real Ravi with nothing on screen to explain
   * why.
   *
   * Falls back to a free-text input if the roster could not be loaded, rather
   * than rendering an empty select — an empty dropdown is a dead end, and the
   * roster failing is not a reason to block the whole form.
   *
   * Whoever already has an arrangement is marked, so it is obvious when you are
   * about to supersede one rather than set a first.
   */
  function rosterSelect(id, current) {
    if (!state.roster.length) {
      return '<input class="haa-in" id="' + id + '" placeholder="person@company.com">';
    }
    current = current || {};
    return '<select class="haa-in" id="' + id + '"><option value="">Select an employee…</option>' +
      state.roster.map(function (u) {
        return '<option value="' + esc(u.email) + '">' + esc(u.name) + ' (' + esc(u.email) + ')' +
          (current[u.email] ? esc('  · ' + current[u.email]) : '') + '</option>';
      }).join('') + '</select>';
  }

  /* A single field that is both the picker and the search box: click it (or
   * type) and a filtered list of the roster drops open underneath, the way a
   * searchable select behaves. The roster of a mid-size company does not fit
   * on screen as a plain dropdown, and scrolling it to find one name is slow.
   *
   * `id` keeps working as a plain value holder — a hidden input, read with
   * the same val(id) / document.getElementById(id).value everything else
   * already uses — so only the markup changed, not how callers read it.
   * Falls back to rosterSelect's own free-text input when the roster is
   * empty, since there is nothing to pick from or search.
   */
  function rosterCombobox(id, current) {
    if (!state.roster.length) return rosterSelect(id, current);
    current = current || {};
    var opts = state.roster.map(function (u) {
      var tag = current[u.email] ? '  · ' + current[u.email] : '';
      return '<div class="haa-combo-opt" data-val="' + esc(u.email) + '" data-text="' +
        esc((u.name + ' ' + u.email + tag).toLowerCase()) + '">' +
        esc(u.name) + ' <span style="color:var(--haa-faint)">(' + esc(u.email) + ')</span>' +
        (tag ? '<span style="color:var(--haa-faint)">' + esc(tag) + '</span>' : '') + '</div>';
    }).join('');
    return '<div class="haa-combo" data-combo="' + id + '">' +
      '<input type="hidden" id="' + id + '">' +
      '<input class="haa-in haa-combo-in" type="text" id="' + id + '-search" ' +
      'placeholder="Search employee…" autocomplete="off">' +
      '<div class="haa-combo-list" id="' + id + '-list">' + opts + '</div>' +
      '</div>';
  }

  // One delegated listener for the whole page lifetime closes any open combo
  // clicked outside of, rather than each bindRosterCombobox() call adding its
  // own document listener — this runs again on every render() (every tab
  // switch, every create/edit/delete), and a fresh listener each time would
  // leak for as long as the admin panel stays open.
  var comboOutsideBound = false;
  function ensureComboOutsideHandler() {
    if (comboOutsideBound) return;
    comboOutsideBound = true;
    document.addEventListener('mousedown', function (e) {
      document.querySelectorAll('.haa-combo-list.open').forEach(function (l) {
        var wrap = l.closest('.haa-combo');
        if (wrap && !wrap.contains(e.target)) l.classList.remove('open');
      });
    });
  }

  function bindRosterCombobox(body, id) {
    var wrap = body.querySelector('.haa-combo[data-combo="' + id + '"]');
    if (!wrap) return;
    var hidden = wrap.querySelector('#' + id);
    var input = wrap.querySelector('#' + id + '-search');
    var list = wrap.querySelector('#' + id + '-list');
    if (!hidden || !input || !list) return;

    function filter() {
      var q = input.value.toLowerCase().trim();
      var opts = list.querySelectorAll('.haa-combo-opt');
      for (var i = 0; i < opts.length; i++) {
        opts[i].hidden = !!q && opts[i].getAttribute('data-text').indexOf(q) === -1;
      }
    }
    function open() { filter(); list.classList.add('open'); }

    input.addEventListener('focus', open);
    input.addEventListener('click', open);
    input.addEventListener('input', function () { hidden.value = ''; open(); });
    list.addEventListener('mousedown', function (e) {
      var opt = e.target.closest('.haa-combo-opt');
      if (!opt) return;
      e.preventDefault();
      hidden.value = opt.getAttribute('data-val');
      input.value = opt.textContent.trim();
      list.classList.remove('open');
    });
    ensureComboOutsideHandler();
  }

  // Sets both halves of a rosterCombobox field — the hidden value callers
  // read and the visible search text — e.g. when Edit pre-fills the form.
  function setRosterCombobox(id, email) {
    var hidden = document.getElementById(id);
    if (!hidden) return;
    hidden.value = email || '';
    var input = document.getElementById(id + '-search');
    if (!input) return;
    var match = state.roster.find(function (u) { return u.email === email; });
    input.value = match ? (match.name + ' (' + match.email + ')') : (email || '');
  }

  /* Search + paging for the shift-assignments table — sidecar style, like
   * hrms-hris-pager.js: every row is already in the DOM (rendered once by
   * shiftsHtml()), this only shows/hides which ones are on the current page
   * of the current search. That keeps the search box from ever losing focus
   * mid-keystroke, which a full re-render on every character would cause.
   */
  function pageNumberList(current, pages) {
    // 1 … 4 5 6 … 12 — first, last and the current page's immediate neighbours
    var out = [], last = 0;
    for (var p = 1; p <= pages; p++) {
      if (p === 1 || p === pages || Math.abs(p - current) <= 1) {
        if (last && p - last > 1) out.push(0);
        out.push(p); last = p;
      }
    }
    return out;
  }

  function applyAsgPager(body) {
    var tbl = body.querySelector('#haa-asg-tbl');
    var pagerBox = body.querySelector('#haa-asg-pager');
    if (!tbl || !pagerBox) return;
    var emptyRow = tbl.querySelector('#haa-asg-empty-row');
    var rows = Array.prototype.slice.call(tbl.querySelectorAll('tbody > tr[data-search]'));
    var searchEl = body.querySelector('#haa-asg-search');
    var q = ((searchEl ? searchEl.value : state.asgSearch) || '').toLowerCase().trim();

    var matched = rows.filter(function (tr) { return !q || tr.getAttribute('data-search').indexOf(q) !== -1; });
    var total = matched.length;
    var size = state.asgPageSize || 10;
    var pages = Math.max(1, Math.ceil(total / size));
    if (state.asgPage > pages) state.asgPage = pages;
    if (state.asgPage < 1) state.asgPage = 1;
    var from = (state.asgPage - 1) * size, to = Math.min(total, from + size);

    rows.forEach(function (tr) { tr.style.display = 'none'; });
    for (var i = from; i < to; i++) matched[i].style.display = '';

    if (emptyRow) {
      emptyRow.style.display = total ? 'none' : '';
      emptyRow.querySelector('td').textContent = q
        ? 'No employee matches "' + searchEl.value + '".'
        : 'No individual assignments — everyone is on the default shift.';
    }

    var sizeOpts = [10, 25, 50].map(function (n) {
      return '<option value="' + n + '"' + (n === size ? ' selected' : '') + '>' + n + ' / page</option>';
    }).join('');
    // The site's one pager (hrms-pager.css, same as the Dashboard directory).
    pagerBox.className = 'hrms-dir-pagination';
    pagerBox.innerHTML = '<div class="hrms-dir-pagination-controls">' +
      '<label class="hrms-dir-page-size"><select id="haa-asg-pagesize" aria-label="Rows per page">' + sizeOpts + '</select></label>' +
      '<button type="button" class="hrms-dir-page-btn" data-asg-pg="prev" aria-label="Previous page"' + (state.asgPage <= 1 ? ' disabled' : '') + '>Prev</button>' +
      '<span class="hrms-dir-page-current" aria-current="page">' + state.asgPage + '</span>' +
      '<button type="button" class="hrms-dir-page-btn" data-asg-pg="next" aria-label="Next page"' + (state.asgPage >= pages ? ' disabled' : '') + '>Next</button>' +
      '</div>';

    pagerBox.querySelector('#haa-asg-pagesize').onchange = function (e) {
      state.asgPageSize = parseInt(e.target.value, 10) || 10;
      state.asgPage = 1;
      applyAsgPager(body);
    };
    pagerBox.querySelectorAll('[data-asg-pg]').forEach(function (btn) {
      btn.onclick = function () {
        var v = btn.getAttribute('data-asg-pg');
        state.asgPage = v === 'prev' ? state.asgPage - 1 : v === 'next' ? state.asgPage + 1 : parseInt(v, 10) || 1;
        applyAsgPager(body);
      };
    });
  }

  function bindAsgPager(body) {
    var tbl = body.querySelector('#haa-asg-tbl');
    if (!tbl) return;
    setAsgColumnWidths(tbl);
    var searchEl = body.querySelector('#haa-asg-search');
    if (searchEl) {
      searchEl.addEventListener('input', function () {
        state.asgSearch = searchEl.value;
        state.asgPage = 1;
        applyAsgPager(body);
      });
    }
    applyAsgPager(body);
  }

  function setAsgColumnWidths(table) {
    var columns = table.querySelectorAll('colgroup col');
    var widths = state.editingAssignmentId != null
      ? ['17.6%', '17.6%', '17.6%', '17.6%', '17.6%', '12%']
      : ['22%', '15%', '19%', '14%', '14%', '16%'];
    for (var i = 0; i < columns.length; i++) columns[i].style.width = widths[i];
  }

  function bindAssignmentRowEvents(row) {
    var editButton = row.querySelector('[data-edit-asg]');
    if (editButton) editButton.onclick = function (e) {
      e.preventDefault();
      e.stopPropagation();
      var id = editButton.getAttribute('data-edit-asg');
      var assignment = state.assignments.find(function (item) { return String(item.id) === String(id); });
      if (!assignment) return toast('Could not find that shift assignment. Refresh and try again.', true);
      var previousId = state.editingAssignmentId;
      state.editingAssignmentId = assignment.id;
      if (previousId != null && String(previousId) !== String(id)) replaceAssignmentRow(previousId);
      replaceAssignmentRow(id, true);
    };

    var cancelButton = row.querySelector('[data-cancel-asg]');
    if (cancelButton) cancelButton.onclick = function (e) {
      e.preventDefault();
      var id = cancelButton.getAttribute('data-cancel-asg');
      state.editingAssignmentId = null;
      replaceAssignmentRow(id, true);
    };

    var saveButton = row.querySelector('[data-save-asg]');
    if (!saveButton) return;
    saveButton.onclick = function (e) {
      e.preventDefault();
      var id = saveButton.getAttribute('data-save-asg');
      var assignment = state.assignments.find(function (item) { return String(item.id) === String(id); });
      if (!assignment) return toast('Could not find that shift assignment. Refresh and try again.', true);
      var nameInput = row.querySelector('[data-inline-asg-name="' + id + '"]');
      var shiftSelect = row.querySelector('[data-inline-asg-shift="' + id + '"]');
      var timezoneSelect = row.querySelector('[data-inline-asg-tz="' + id + '"]');
      var fromInput = row.querySelector('[data-inline-asg-from="' + id + '"]');
      var toInput = row.querySelector('[data-inline-asg-to="' + id + '"]');
      var shiftId = parseInt(shiftSelect.value, 10);
      var employeeName = nameInput.value.trim();
      var from = fromInput.value;
      var to = toInput.value;
      if (!employeeName) return toast('Employee name is required', true);
      if (!from || !shiftId) return toast('Shift and start date are required', true);
      if (to && to < from) return toast('The end date cannot be before the start date', true);
      saveButton.disabled = true;
      saveButton.textContent = 'Saving…';
      var rosterEntry = state.roster.find(function (employee) {
        return employee.email === assignment.email;
      });
      var originalEmployeeName = rosterEntry && rosterEntry.name ? rosterEntry.name : assignment.email;
      var nameChanged = employeeName !== originalEmployeeName;
      var employeeNameSaved = false;
      var saveName = nameChanged
        ? api('/api/users/' + encodeURIComponent(assignment.email), {
            method: 'PUT',
            body: JSON.stringify({ name: employeeName })
          }).then(function () { employeeNameSaved = true; })
        : Promise.resolve();
      saveName.then(function () {
        return api('/api/shift-assignments/' + encodeURIComponent(id), {
          method: 'PUT',
          body: JSON.stringify({
            email: assignment.email, shift: shiftId, shiftId: shiftId,
            effectiveFrom: from, effective_from: from,
            effectiveTo: to || null, effective_to: to || null,
            timezone: timezoneSelect.value || 'IST'
          })
        });
      }).then(function () {
        state.editingAssignmentId = null;
        toast('Shift assignment updated');
        loadAll();
      }).catch(function (error) {
        saveButton.disabled = false;
        saveButton.textContent = 'Save';
        if (employeeNameSaved) {
          loadAll().then(function () {
            toast('Employee name updated, but shift assignment could not be saved: ' + error.message, true);
          });
        } else {
          toast(error.message, true);
        }
      });
    };
  }

  function replaceAssignmentRow(id, focusEditor) {
    var overlay = document.getElementById(OVERLAY_ID);
    var body = overlay && overlay.querySelector('.haa-body');
    var currentRow = body && body.querySelector('#haa-asg-tbl [data-assignment-row="' + id + '"]');
    if (!currentRow) return;
    var temp = document.createElement('div');
    temp.innerHTML = shiftsHtml();
    var replacement = temp.querySelector('[data-assignment-row="' + id + '"]');
    if (!replacement) return;
    currentRow.parentNode.replaceChild(replacement, currentRow);
    var table = body.querySelector('#haa-asg-tbl');
    if (table) setAsgColumnWidths(table);
    bindAssignmentRowEvents(replacement);
    applyAsgPager(body);
    if (focusEditor) {
      var focusTarget = replacement.querySelector('[data-inline-asg-name], [data-edit-asg]');
      if (focusTarget) {
        if (replacement.scrollIntoView) replacement.scrollIntoView({ block: 'nearest' });
        try { focusTarget.focus({ preventScroll: true }); } catch (_) { focusTarget.focus(); }
      }
    }
  }

  function employeePicker() {
    if (!state.roster.length) {
      return '<input class="haa-in" id="haa-wa-email" placeholder="person@company.com">' +
        (state.errors.roster
          ? '<div style="font-size:11px;color:var(--haa-warn-fg);margin-top:4px">Employee list ' +
            'unavailable — type the address exactly.</div>'
          : '');
    }
    var have = {};
    state.arrangements.forEach(function (a) { have[a.email] = a.arrangement; });
    return rosterCombobox('haa-wa-email', have);
  }

  function arrangementsHtml() {
    var may = can('attendance.manage_arrangement');
    var rows = state.arrangements.map(function (a) {
      return '<tr><td>' + esc(a.employee || a.email) +
        (a.employee ? '<div style="font-size:11px;color:var(--haa-faint)">' + esc(a.email) + '</div>' : '') +
        '</td>' +
        '<td>' + arrangementPill(a.arrangement) + '</td>' +
        '<td style="font-size:13px">' + describeArrangement(a) + '</td>' +
        '<td style="font-size:13px">' + esc(a.effectiveFrom || '—') + '</td>' +
        '<td style="text-align:right">' +
        (may ? '<button class="haa-btn sec" data-arr-hist="' + esc(a.email) + '">History</button> ' +
               '<button class="haa-btn dgr" data-arr-del="' + a.id + '">Delete</button>' : '') +
        '</td></tr>';
    }).join('');

    var dayBoxes = WEEKDAYS.map(function (d) {
      return '<label style="display:inline-flex;align-items:center;gap:4px;margin-right:10px;font-size:13px">' +
        '<input type="checkbox" class="haa-wa-day" value="' + d[0] + '"> ' + d[1] + '</label>';
    }).join('');

    var form = !may ? '' :
      '<div class="haa-card">' +
      '<div style="font-weight:700;margin-bottom:12px;font-size:14px;">Set a work arrangement</div>' +
      '<div class="haa-grid" style="margin-bottom:12px">' +
      '<div><label class="haa-lbl">Employee</label>' + employeePicker() + '</div>' +
      '<div><label class="haa-lbl">Arrangement</label>' +
      '<select class="haa-in" id="haa-wa-kind">' +
      '<option value="onsite">Onsite — office only</option>' +
      '<option value="hybrid">Hybrid — some remote days</option>' +
      '<option value="remote">Remote — works remotely full time</option>' +
      '</select></div>' +
      '<div><label class="haa-lbl">Effective from</label>' +
      '<input class="haa-in" id="haa-wa-from" type="date"></div>' +
      '</div>' +
      // Hybrid-only controls. Hidden rather than disabled: an onsite employee
      // has no remote days, and showing greyed-out day boxes invites the
      // reading that they exist but are switched off.
      '<div id="haa-wa-hybrid" style="display:none;border-top:1px solid var(--haa-line);padding-top:12px;margin-bottom:12px">' +
      '<label class="haa-lbl">Fixed remote days</label>' +
      '<div style="margin-bottom:10px">' + dayBoxes + '</div>' +
      '<div class="haa-grid">' +
      '<div><label class="haa-lbl">…or days per week</label>' +
      '<input class="haa-in" id="haa-wa-perweek" type="number" min="0" max="7" value="0"></div>' +
      '</div>' +
      '<div style="font-size:12px;color:var(--haa-muted);margin-top:8px">' +
      'Tick specific days for a team with fixed in-office days. Otherwise leave them ' +
      'unticked and set a number — the employee picks which days, up to that many a week. ' +
      'Ticked days win: the weekly number is ignored when any day is ticked.' +
      '</div></div>' +
      '<div><label class="haa-lbl">Note (optional)</label>' +
      '<input class="haa-in" id="haa-wa-note" placeholder="Agreed with manager, reviewed in Jan"></div>' +
      '<div style="margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap">' +
      '<button class="haa-btn" id="haa-wa-save">Save arrangement</button>' +
      '<span style="font-size:12px;color:var(--haa-muted)">Saving does not overwrite the current ' +
      'arrangement — it ends it the day before this one starts, so past attendance stays ' +
      'judged by the rule that applied at the time.</span>' +
      '</div></div>';

    return errorBanner('arrangements') + form +
      (state.arrangements.length
        ? '<table class="haa-tbl haa-arrangements-tbl"><thead><tr><th>Employee</th><th>Arrangement</th>' +
          '<th>Remote entitlement</th><th>Since</th><th></th></tr></thead><tbody>' +
          rows + '</tbody></table>'
        : (state.errors.arrangements ? ''
          : '<div class="haa-empty">No arrangements set. Everyone is treated as ' +
            'office-based and needs an approved WFH request to work remotely.</div>'));
  }

  /* Registered home addresses awaiting confirmation.
   *
   * Shown above the off-site queue because it gates it: an employee with no
   * confirmed home produces unverified WFH days rather than review items, so
   * an empty off-site queue can mean "nobody is working away from home" or
   * "nobody's home is registered yet", and those need telling apart.
   *
   * The map is the whole point of reviewing this. "17.4485, 78.3908" tells a
   * reviewer nothing; a circle over a residential street tells them whether to
   * confirm it, and a circle over an office park or a motorway tells them not
   * to. The captured GPS accuracy is shown for the same reason.
   */
  /* Every employee's home-location status, so "Not set up" is visible too. */
  var HOME_TONES = { 'Approved': 'var(--haa-ok-bg,#dcfce7);color:var(--haa-ok-fg,#166534)',
                     'Pending review': 'var(--haa-warn-bg);color:var(--haa-warn-fg)',
                     'Change requested': 'var(--haa-info-bg);color:var(--haa-info-fg)',
                     'Rejected': 'var(--haa-err-soft);color:var(--haa-err-fg)',
                     'Not set up': 'var(--haa-chip);color:var(--haa-text2)' };
  function homeStatusTable() {
    var byEmail = {};
    state.homes.forEach(function (h) { byEmail[h.email] = h; });
    var rows = state.roster.map(function (u) {
      var h = byEmail[u.email];
      var st = h ? (h.homeStatus || h.status) : 'Not set up';
      return { name: u.name, email: u.email, status: st,
               when: h ? (h.reviewedAt || '') : '', reviewer: h ? (h.reviewer || '') : '' };
    });
    var filter = state.homeFilter || 'all';
    var counts = {};
    rows.forEach(function (r) { counts[r.status] = (counts[r.status] || 0) + 1; });
    var shown = rows.filter(function (r) { return filter === 'all' || r.status === filter; });
    var chips = ['all', 'Approved', 'Pending review', 'Change requested', 'Rejected', 'Not set up'].map(function (k) {
      var n = k === 'all' ? rows.length : (counts[k] || 0);
      return '<button class="haa-btn' + (filter === k ? '' : ' sec') + '" data-home-filter="' + esc(k) + '" style="font-size:11.5px;padding:4px 10px">' +
        esc(k === 'all' ? 'All' : k) + ' (' + n + ')</button>';
    }).join(' ');
    return '<div class="haa-card" style="margin-top:16px"><div style="font-weight:700;font-size:14px;margin-bottom:10px">Home location status</div>' +
      '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">' + chips + '</div>' +
      (shown.length ? '<table class="haa-tbl haa-home-status-tbl"><thead><tr><th>Employee</th><th>Status</th><th>Last decision</th></tr></thead><tbody>' +
        shown.map(function (r) {
          return '<tr><td>' + esc(r.name) + '<div style="font-size:11px;color:var(--haa-faint)">' + esc(r.email) + '</div></td>' +
            '<td><span class="haa-pill" style="background:' + (HOME_TONES[r.status] || HOME_TONES['Not set up']) + '">' + esc(r.status) + '</span></td>' +
            '<td style="font-size:12px;color:var(--haa-muted)">' + esc(r.when ? r.when.slice(0, 16) + (r.reviewer ? ' · ' + r.reviewer : '') : '—') + '</td></tr>';
        }).join('') + '</tbody></table>' : '<div class="haa-empty">Nobody in this state.</div>') + '</div>';
  }

  /* Proposed replacements for approved homes. The approved fence keeps
     verifying WFH check-ins until one of these is approved here. */
  function homeChangesHtml() {
    var may = can('attendance.approve_offsite');
    var list = state.homeChanges || [];
    if (!list.length) return '';
    return '<div class="haa-card" style="margin-top:16px"><div style="font-weight:700;font-size:14px;margin-bottom:4px">' +
      'Home location changes awaiting approval (' + list.length + ')</div>' +
      '<div style="font-size:12.5px;color:var(--haa-muted);margin-bottom:12px">The current approved location stays in use until you approve the new one.</div>' +
      '<div style="display:flex;gap:16px;flex-wrap:wrap">' + list.map(function (c) {
        var prev = c.previous || {};
        return '<div style="border:1px solid var(--haa-line);border-radius:10px;padding:12px;max-width:760px">' +
          '<div style="font-weight:600;font-size:13px">' + esc(c.email) + '</div>' +
          '<div style="font-size:12px;color:var(--haa-muted);margin:2px 0 10px">Requested ' + esc((c.requestedAt || '').slice(0, 16)) +
          (c.captureMethod === 'manual'
            ? ' · <b style="color:var(--haa-warn-fg)">Entered manually</b> — not captured by GPS; check the map before approving'
            : ' · GPS ' + (c.capturedAccuracy ? '±' + Math.round(c.capturedAccuracy) + ' m' : 'unknown accuracy')) +
          '<div style="color:var(--haa-text2);margin-top:4px">Reason: “' + esc(c.reason || '—') + '”</div></div>' +
          '<div style="display:flex;gap:12px;flex-wrap:wrap">' +
            (prev.latitude != null ? '<div><div style="font-size:11px;font-weight:700;margin-bottom:4px">CURRENT (approved)</div>' +
              renderMap({ lat: prev.latitude, lng: prev.longitude, radius: prev.radiusMeters || 150, label: 'Current', width: 340, height: 200 }) + '</div>' : '') +
            '<div><div style="font-size:11px;font-weight:700;margin-bottom:4px">PROPOSED</div>' +
              renderMap({ lat: c.latitude, lng: c.longitude, radius: c.radiusMeters, label: 'Proposed', width: 340, height: 200 }) + '</div>' +
          '</div>' +
          (may
            ? '<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;align-items:center">' +
              '<input class="haa-in" data-hc-note="' + c.id + '" placeholder="Note to the employee (optional)" style="flex:1;min-width:200px">' +
              '<button class="haa-btn" data-hc-ok="' + c.id + '">Approve change</button>' +
              '<button class="haa-btn dgr" data-hc-no="' + c.id + '">Reject</button></div>'
            : '<div style="font-size:12px;color:var(--haa-muted);margin-top:10px">You do not have permission to approve home locations.</div>') +
          '</div>';
      }).join('') + '</div></div>';
  }

  function homesHtml() {
    return homesQueueHtml() + homeChangesHtml() + homeStatusTable();
  }

  function homesQueueHtml() {
    var may = can('attendance.approve_offsite');
    var pending = state.homes.filter(function (h) { return h.status === 'Pending'; });
    if (!pending.length) {
      var confirmed = state.homes.filter(function (h) { return h.status === 'Approved'; }).length;
      return errorBanner('homes') +
        '<div class="haa-card"><div style="font-weight:700;font-size:14px;margin-bottom:6px">' +
        'Home addresses</div><div style="font-size:13px;color:var(--haa-muted)">' +
        (confirmed
          ? confirmed + ' confirmed. Nothing waiting.'
          : 'None registered yet. Work-from-home check-ins are recorded but stay ' +
            'unverified until employees register a home address and it is confirmed.') +
        '</div></div>';
    }
    return errorBanner('homes') +
      '<div class="haa-card"><div style="font-weight:700;font-size:14px;margin-bottom:12px">' +
      'Home addresses awaiting confirmation (' + pending.length + ')</div>' +
      '<div style="display:flex;gap:16px;flex-wrap:wrap">' +
      pending.map(function (h) {
        var acc = h.capturedAccuracy;
        return '<div style="border:1px solid var(--haa-line);border-radius:10px;padding:12px;max-width:400px">' +
          '<div style="font-weight:600;font-size:13px;margin-bottom:2px">' + esc(h.email) + '</div>' +
          '<div style="font-size:12px;color:var(--haa-muted);margin-bottom:10px">' +
          (h.captureMethod === 'manual'
            ? '<b style="color:var(--haa-warn-fg)">Coordinates entered manually</b> (the device had no precise fix) — check the map carefully'
            : 'Captured at GPS ' + (acc ? '±' + Math.round(acc) + ' m' : 'unknown accuracy')) +
          ' · ' + esc(h.radiusMeters) + ' m radius' +
          (acc && acc > 100
            ? '<div style="color:var(--haa-warn-fg);margin-top:3px">Captured from a poor fix — ' +
              'check the map carefully before confirming.</div>'
            : '') +
          '</div>' +
          renderMap({ lat: h.latitude, lng: h.longitude, radius: h.radiusMeters,
                      label: 'Home', width: 360, height: 220 }) +
          (may
            ? '<div style="margin-top:10px">' +
              '<button class="haa-btn" data-home-ok="' + h.id + '">Confirm</button> ' +
              '<button class="haa-btn dgr" data-home-no="' + h.id + '">Reject</button></div>'
            : '<div style="font-size:12px;color:var(--haa-muted);margin-top:10px">You do not have ' +
              'permission to confirm home addresses.</div>') +
          '</div>';
      }).join('') +
      '</div></div>';
  }

  /* ── tab: off-site reviews ───────────────────────────────────────────── */
  function reviewsHtml() {
    if (!state.reviews.length) {
      return errorBanner('reviews') +
        (state.errors.reviews ? ''
          : '<div class="haa-empty">Nothing waiting. Off-site check-ins appear here for approval.</div>');
    }
    // Nearest fence gives the map something to measure the check-in against.
    function nearestFence(lat, lng) {
      var best = null, bestD = Infinity;
      state.fences.forEach(function (f) {
        if (f.isActive === false) return;
        var d = haversine(lat, lng, Number(f.latitude), Number(f.longitude));
        if (d < bestD) { bestD = d; best = f; }
      });
      return best;
    }

    return state.reviews.map(function (r) {
      var hasPos = r.latitude != null && r.longitude != null;
      var fence = hasPos ? nearestFence(Number(r.latitude), Number(r.longitude)) : state.fences[0];
      var mapHtml = (hasPos && fence)
        ? renderMap({
            lat: fence.latitude, lng: fence.longitude,
            radius: fence.radiusMeters || fence.radius_meters || 0,
            label: fence.name,
            pointLat: r.latitude, pointLng: r.longitude,
            width: 340, height: 210
          })
        : '<div class="haa-empty" style="padding:16px">' +
          (hasPos ? 'No office location defined to compare against.'
                  : 'The browser gave no position for this check-in.') + '</div>';

      return '<div class="haa-card" style="display:flex;gap:18px;flex-wrap:wrap;align-items:flex-start">' +
        '<div style="flex:0 0 340px;max-width:100%">' + mapHtml + '</div>' +
        '<div style="flex:1;min-width:220px">' +
        '<div style="font-weight:700;font-size:14px;color:var(--haa-text)">' + esc(r.employee || r.email) + '</div>' +
        '<div style="font-size:12px;color:var(--haa-muted);margin-bottom:10px">' + esc(r.email) + '</div>' +
        '<div style="font-size:12px;color:var(--haa-muted)">Checked in</div>' +
        '<div style="font-size:13px;margin-bottom:10px">' + esc(r.date || '') + ' at ' +
        esc((r.checkIn || '').slice(11, 16) || '—') + '</div>' +
        '<div style="font-size:12px;color:var(--haa-muted)">Reason given</div>' +
        '<div style="font-size:13px;margin-bottom:14px;white-space:pre-wrap">' +
        esc(r.reason || '—') + '</div>' +
        (hasPos ? '<a href="https://maps.google.com/?q=' + esc(r.latitude) + ',' + esc(r.longitude) +
          '" target="_blank" rel="noopener" style="color:var(--haa-link);font-size:12px">Open in Google Maps</a><br><br>' : '') +
        // Deciding is a separate grant from reading the queue: someone who can
        // open this panel (attendance.edit) is not necessarily trusted to clear
        // a check-in from outside the fence. Showing buttons the server would
        // refuse just moves the refusal later and makes it look like a fault.
        (can('attendance.approve_offsite')
          ? '<button class="haa-btn" data-ok="' + r.id + '">Approve</button> ' +
            '<button class="haa-btn dgr" data-no="' + r.id + '">Reject</button>'
          : '<div style="font-size:12px;color:var(--haa-muted)">You do not have permission ' +
            'to approve or reject off-site check-ins.</div>') +
        '</div></div>';
    }).join('');
  }

  /* ── tab: interactive map & heatmap ───────────────────────────────────── */
  function liveMapHtml() {
    var feed = state.mapFeed || { fences: state.fences || [], employees: [] };
    var emps = feed.employees || [];
    var fences = feed.fences || state.fences || [];
    var absent = getAbsentEmployees();

    var totalActive = emps.length;
    var totalRoster = state.roster.length || (totalActive + absent.length);
    var lateCount = emps.filter(function (e) { return calculateLateMinutes(e) > 0 && !e.isAbsent; }).length;
    var onSiteCount = emps.filter(function (e) { return e.geoVerified && !e.isWfh && !e.isAbsent && calculateLateMinutes(e) === 0; }).length;
    var wfhCount = emps.filter(function (e) { return e.isWfh && !e.isAbsent; }).length;
    var absentCount = absent.length;
    var pendingCount = emps.filter(function (e) { return e.locationStatus === 'Pending' || e.status === 'Pending Review'; }).length;

    var depts = {};
    emps.concat(absent).forEach(function (e) { if (e.department) depts[e.department] = true; });
    var deptList = Object.keys(depts).sort();

    var deptOptions = '<option value="all">All Departments</option>' +
      deptList.map(function (d) {
        return '<option value="' + esc(d) + '"' + (state.deptFilter === d ? ' selected' : '') + '>' + esc(d) + '</option>';
      }).join('');

    return '' +
      '<div class="haa-map-toolbar" style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:12px;">' +
      '  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
      '    <div class="haa-map-btn-group" style="display:inline-flex;background:var(--haa-surface,#fff);border:1px solid var(--haa-line,#cbd5e1);border-radius:8px;padding:3px;">' +
      '      <button class="haa-map-tbtn ' + (state.mapMode !== 'heatmap' ? 'on' : '') + '" data-map-mode="markers">📍 Pins & Clusters</button>' +
      '      <button class="haa-map-tbtn ' + (state.mapMode === 'heatmap' ? 'on' : '') + '" data-map-mode="heatmap">🔥 Attendance Heatmap</button>' +
      '    </div>' +
      '    <div class="haa-map-filter-group" style="display:inline-flex;gap:4px;flex-wrap:wrap;">' +
      '      <button class="haa-map-chip ' + (state.mapFilter === 'all' ? 'on' : '') + '" data-map-flt="all">All (' + (totalActive + absentCount) + ')</button>' +
      '      <button class="haa-map-chip ' + (state.mapFilter === 'onsite' ? 'on' : '') + '" data-map-flt="onsite">🟢 On-Site (' + onSiteCount + ')</button>' +
      '      <button class="haa-map-chip ' + (state.mapFilter === 'late' ? 'on' : '') + '" data-map-flt="late">🟠 Late (' + lateCount + ')</button>' +
      '      <button class="haa-map-chip ' + (state.mapFilter === 'wfh' ? 'on' : '') + '" data-map-flt="wfh">🏠 Remote (' + wfhCount + ')</button>' +
      '      <button class="haa-map-chip ' + (state.mapFilter === 'absent' ? 'on' : '') + '" data-map-flt="absent">🔴 Absent (' + absentCount + ')</button>' +
      '      <button class="haa-map-chip ' + (state.mapFilter === 'pending' ? 'on' : '') + '" data-map-flt="pending">⏳ Pending (' + pendingCount + ')</button>' +
      '    </div>' +
      '  </div>' +
      '  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">' +
      '    <div style="position:relative;display:inline-flex;align-items:center;">' +
      '      <span style="position:absolute;left:9px;font-size:12px;color:var(--haa-muted,#64748b);pointer-events:none;">🔎</span>' +
      '      <input class="haa-map-search-in" id="haa-map-search" type="text" placeholder="Search staff, office, address…" value="' + esc(state.searchQuery || '') + '" />' +
      '    </div>' +
      '    <select class="haa-in" id="haa-map-dept" style="padding:6px 12px;font-size:12px;height:34px;border-radius:7px;width:220px;min-width:220px;box-sizing:border-box;">' + deptOptions + '</select>' +
      '    <button class="haa-btn sec" id="haa-map-refresh" style="height:34px;display:flex;align-items:center;justify-content:center;gap:4px;font-size:12px;width:220px;min-width:220px;box-sizing:border-box;">🔄 Refresh</button>' +
      '  </div>' +
      '</div>' +
      '<div id="haa-live-map-container" style="position:relative;width:100%;height:560px;border-radius:12px;overflow:hidden;border:1px solid var(--haa-line,#cbd5e1);background:var(--haa-map-bg,#f8fafc);box-shadow:0 4px 20px rgba(0,0,0,0.12);"></div>' +
      '<div class="haa-map-stats-strip" style="display:flex;align-items:center;gap:16px;flex-wrap:wrap;margin-top:12px;padding:10px 14px;background:var(--haa-surface,#fff);border:1px solid var(--haa-line,#cbd5e1);border-radius:8px;font-size:12px;color:var(--haa-muted,#64748b);">' +
      '  <div><strong style="color:var(--haa-text,#0f172a);">' + totalActive + '</strong> Checked-In Today</div>' +
      '  <div><span style="color:#10b981;">●</span> <strong style="color:var(--haa-text,#0f172a);">' + onSiteCount + '</strong> On-Site Verified</div>' +
      '  <div><span style="color:#f59e0b;">●</span> <strong style="color:var(--haa-text,#0f172a);">' + lateCount + '</strong> Late Arrivals</div>' +
      '  <div><span style="color:#8b5cf6;">●</span> <strong style="color:var(--haa-text,#0f172a);">' + wfhCount + '</strong> Remote / WFH</div>' +
      '  <div><span style="color:#ef4444;">●</span> <strong style="color:var(--haa-text,#0f172a);">' + absentCount + '</strong> Absent / Unaccounted</div>' +
      '  <div><span style="color:#eab308;">●</span> <strong style="color:var(--haa-text,#0f172a);">' + pendingCount + '</strong> Awaiting Approval</div>' +
      '  <div><strong style="color:var(--haa-text,#0f172a);">' + fences.length + '</strong> Office Geofences</div>' +
      '</div>';
  }

  /* ── render ──────────────────────────────────────────────────────────── */
  function render() {
    var el = document.getElementById(OVERLAY_ID);
    if (!el) return;
    var body = el.querySelector('.haa-body');
    var tabs = el.querySelectorAll('.haa-tab');
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].className = 'haa-tab' + (tabs[i].getAttribute('data-tab') === state.tab ? ' on' : '');
    }
    // On a phone the tab row swipes sideways: bring the chosen tab to the middle
    // of the row so it is never left half hidden at the edge.
    try {
      var strip = el.querySelector('.haa-tabs');
      var onTab = el.querySelector('.haa-tab.on');
      if (strip && onTab && strip.scrollWidth > strip.clientWidth + 1) {
        var sr = strip.getBoundingClientRect(), tr = onTab.getBoundingClientRect();
        var to = strip.scrollLeft + (tr.left - sr.left) - (strip.clientWidth - tr.width) / 2;
        to = Math.max(0, Math.min(to, strip.scrollWidth - strip.clientWidth));
        if (Math.abs(to - strip.scrollLeft) > 2) {
          if (strip.scrollTo && !document.hidden) strip.scrollTo({ left: to, behavior: 'smooth' }); else strip.scrollLeft = to;
        }
      }
    } catch (_) {}
    if (state.busy) { body.innerHTML = '<div class="haa-empty">Loading…</div>'; return; }
    body.innerHTML = state.tab === 'live_map' ? liveMapHtml()
      : state.tab === 'fences' ? fencesHtml()
      : state.tab === 'network' ? networkTabHtml()
      : state.tab === 'shifts' ? shiftsHtml()
      : state.tab === 'arrangements' ? arrangementsHtml()
      : state.tab === 'recalc' ? recalcHtml()
      : (homesHtml() + reviewsHtml());
    wire(body);
    if (state.tab === 'recalc') wireRecalc(body);
  }


  /* ── Recalculate Hours ─────────────────────────────────────────────────
     Days saved before multi-session days added up kept only their last
     session. Preview what recalculating would change (old → new hours per
     day), then apply. Defaults to this month: earlier months may already be
     paid, so including them needs an explicit tick. The server refuses an
     apply if the records moved since the preview. */
  function ymdLocal(d) { return d.getFullYear() + '-' + ('0' + (d.getMonth() + 1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2); }
  function rcState() {
    if (!state.recalc) {
      var now = new Date();
      state.recalc = { from: ymdLocal(new Date(now.getFullYear(), now.getMonth(), 1)), to: ymdLocal(now),
                       email: '', data: null, loading: false, applying: false, allowClosed: false, msg: '', bad: false };
    }
    return state.recalc;
  }
  function hmTxt(m) { m = Math.max(0, Math.round(m || 0)); var h = Math.floor(m / 60); return (h ? h + 'h ' : '') + (m % 60) + 'm'; }
  function recalcHtml() {
    var s = rcState(), d = s.data;
    var monthStart = d ? d.monthStart : null;
    var closed = monthStart ? s.from < monthStart : (s.from < rcState().from && false);
    var html =
      '<div style="font-size:13px;color:var(--haa-sub,#64748b);line-height:1.6;margin-bottom:14px">' +
        'Days where someone checked in and out more than once were saved with only their <b>last</b> session. ' +
        'This rebuilds each closed day from its check-in / check-out records (each session minus its own breaks) and ' +
        'shows what would change. <b>Nothing changes until you click Apply.</b> Every change is noted on that day’s timeline.</div>' +
      '<div style="display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end;margin-bottom:14px">' +
        '<label style="font-size:12px">From<br><input class="haa-in" type="date" id="rc-from" value="' + esc(s.from) + '"></label>' +
        '<label style="font-size:12px">To<br><input class="haa-in" type="date" id="rc-to" value="' + esc(s.to) + '"></label>' +
        '<label style="font-size:12px;flex:1;min-width:200px">Employee email (optional)<br><input class="haa-in" type="email" id="rc-email" placeholder="Everyone" value="' + esc(s.email) + '" style="width:100%"></label>' +
        '<button class="haa-btn" id="rc-preview"' + (s.loading ? ' disabled' : '') + '>' + (s.loading ? 'Checking…' : 'Preview') + '</button>' +
      '</div>';
    if (s.msg) html += '<div style="margin-bottom:12px;padding:10px 12px;border-radius:8px;font-size:13px;background:' + (s.bad ? 'rgba(220,38,38,.12);color:#dc2626' : 'rgba(15,157,88,.12);color:#0f9d58') + '">' + esc(s.msg) + '</div>';
    if (!d) return html + '<div class="haa-empty">Pick a range and click Preview. The default is this month, which has not been paid yet.</div>';
    if (d.includesClosedMonths) {
      html += '<div style="margin-bottom:12px;padding:10px 12px;border-radius:8px;font-size:13px;background:rgba(245,158,11,.14);color:#b45309">' +
        'This range starts before ' + esc(d.monthStart) + '. Those months may already be paid — changing them changes historical figures.</div>';
    }
    if (!d.changes.length) {
      html += '<div class="haa-empty">Nothing to change between ' + esc(d.from) + ' and ' + esc(d.to) + ' — every closed day already adds up.</div>';
    } else {
      html += '<div style="font-size:13px;margin-bottom:8px"><b>' + d.changes.length + '</b> day' + (d.changes.length === 1 ? '' : 's') + ' would change:</div>' +
        '<div style="max-height:340px;overflow:auto;border-radius:8px"><table class="haa-tbl"><thead><tr><th>Date</th><th>Employee</th><th>Worked now</th><th>Worked after</th><th>Overtime now</th><th>Overtime after</th></tr></thead><tbody>' +
        d.changes.map(function (r) {
          var up = r.newWorkedMinutes > r.oldWorkedMinutes;
          return '<tr><td>' + esc(r.date) + '</td><td>' + esc(r.employee) + '<div style="font-size:11px;opacity:.65">' + esc(r.email) + '</div></td>' +
            '<td>' + hmTxt(r.oldWorkedMinutes) + '</td><td style="font-weight:700;color:' + (up ? '#0f9d58' : '#dc2626') + '">' + hmTxt(r.newWorkedMinutes) + '</td>' +
            '<td>' + hmTxt(r.oldOvertimeMinutes) + '</td><td style="font-weight:600">' + hmTxt(r.newOvertimeMinutes) + '</td></tr>';
        }).join('') + '</tbody></table></div>' +
        '<div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-top:14px">' +
          (d.includesClosedMonths ? '<label style="font-size:12.5px;display:flex;gap:6px;align-items:center"><input type="checkbox" id="rc-closed"' + (s.allowClosed ? ' checked' : '') + '> I understand earlier months may already be paid</label>' : '') +
          '<button class="haa-btn" id="rc-apply"' + (s.applying || (d.includesClosedMonths && !s.allowClosed) ? ' disabled' : '') + '>' + (s.applying ? 'Applying…' : 'Apply ' + d.changes.length + ' change' + (d.changes.length === 1 ? '' : 's')) + '</button>' +
          '<button class="haa-btn sec" id="rc-csv">Download CSV</button>' +
        '</div>';
    }
    if (d.skipped && d.skipped.length) {
      html += '<div style="margin-top:14px;font-size:12.5px;color:var(--haa-sub,#64748b)"><b>' + d.skipped.length + '</b> day' + (d.skipped.length === 1 ? ' is' : 's are') +
        ' left as they are — their check-in / check-out records do not pair up (e.g. a check-out was never recorded): ' +
        d.skipped.slice(0, 15).map(function (r) { return esc(r.employee + ' ' + r.date); }).join(', ') + (d.skipped.length > 15 ? ' …' : '') + '</div>';
    }
    return html;
  }
  function recalcQuery() {
    var s = rcState();
    return 'from=' + encodeURIComponent(s.from) + '&to=' + encodeURIComponent(s.to) + (s.email ? '&email=' + encodeURIComponent(s.email) : '');
  }
  function wireRecalc(body) {
    var s = rcState();
    var f = body.querySelector('#rc-from'), t = body.querySelector('#rc-to'), e = body.querySelector('#rc-email');
    if (!f) return;
    function sync() { s.from = f.value; s.to = t.value; s.email = e.value.trim(); }
    [f, t, e].forEach(function (x) { x.onchange = function () { sync(); s.data = null; s.msg = ''; render(); }; });
    body.querySelector('#rc-preview').onclick = function () {
      sync(); s.loading = true; s.msg = ''; s.allowClosed = false; render();
      api('/api/attendance/recalculate?' + recalcQuery())
        .then(function (d) { s.data = d; })
        .catch(function (er) { s.data = null; s.msg = er.message; s.bad = true; })
        .then(function () { s.loading = false; render(); });
    };
    var cl = body.querySelector('#rc-closed');
    if (cl) cl.onchange = function () { s.allowClosed = cl.checked; render(); };
    var csv = body.querySelector('#rc-csv');
    if (csv) csv.onclick = function () {
      var lines = [['date', 'employee', 'email', 'worked_now_min', 'worked_after_min', 'overtime_now_min', 'overtime_after_min']]
        .concat(s.data.changes.map(function (r) { return [r.date, r.employee, r.email, r.oldWorkedMinutes, r.newWorkedMinutes, r.oldOvertimeMinutes, r.newOvertimeMinutes]; }));
      var text = lines.map(function (row) { return row.map(function (v) { return '"' + String(v).replace(/"/g, '""') + '"'; }).join(','); }).join('\n');
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
      a.download = 'attendance-recalculation-' + s.data.from + '-to-' + s.data.to + '.csv';
      a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    };
    var ap = body.querySelector('#rc-apply');
    if (ap) ap.onclick = function () {
      var n = s.data.changes.length;
      if (!window.confirm('Update worked time and overtime on ' + n + ' day' + (n === 1 ? '' : 's') + '? Each change is noted on that day’s timeline.')) return;
      s.applying = true; render();
      api('/api/attendance/recalculate', { method: 'POST', body: JSON.stringify({
        from: s.data.from, to: s.data.to, email: s.email, expect: n, allowClosedMonths: s.allowClosed }) })
        .then(function (r) {
          s.msg = r.applied + ' day' + (r.applied === 1 ? '' : 's') + ' updated.'; s.bad = false; s.data = null;
          toast(s.msg);
        })
        .catch(function (er) { s.msg = er.message; s.bad = true; })
        .then(function () { s.applying = false; render(); });
    };
  }

  function val(id) { var e = document.getElementById(id); return e ? e.value.trim() : ''; }

  function wire(body) {
    var mapHost = body.querySelector('#haa-live-map-container');
    if (mapHost) {
      state.interactiveMap = createInteractiveAttendanceMap(mapHost);

      var modeBtns = body.querySelectorAll('[data-map-mode]');
      for (var mb = 0; mb < modeBtns.length; mb++) {
        (function (b) {
          b.onclick = function () {
            var m = b.getAttribute('data-map-mode');
            state.mapMode = m;
            for (var j = 0; j < modeBtns.length; j++) modeBtns[j].classList.toggle('on', modeBtns[j] === b);
            if (state.interactiveMap) state.interactiveMap.setMode(m);
          };
        })(modeBtns[mb]);
      }

      var filterChips = body.querySelectorAll('[data-map-flt]');
      for (var fc = 0; fc < filterChips.length; fc++) {
        (function (c) {
          c.onclick = function () {
            var f = c.getAttribute('data-map-flt');
            state.mapFilter = f;
            for (var j = 0; j < filterChips.length; j++) filterChips[j].classList.toggle('on', filterChips[j] === c);
            if (state.interactiveMap) state.interactiveMap.setFilter(f);
          };
        })(filterChips[fc]);
      }

      var searchIn = body.querySelector('#haa-map-search');
      if (searchIn) {
        var searchDebounceTimer = null;
        searchIn.oninput = function () {
          clearTimeout(searchDebounceTimer);
          searchDebounceTimer = setTimeout(function () {
            state.searchQuery = searchIn.value;
            if (state.interactiveMap) state.interactiveMap.setSearch(searchIn.value);
          }, 200);
        };
        searchIn.onkeydown = function (e) {
          if (e.key === 'Enter') {
            var q = searchIn.value.trim();
            if (!q) return;
            // First check if matching an office or employee
            var matchedFence = state.fences.find(function (f) { return (f.name || '').toLowerCase().indexOf(q.toLowerCase()) >= 0; });
            if (matchedFence && matchedFence.latitude && matchedFence.longitude) {
              if (state.interactiveMap) state.interactiveMap.panTo(matchedFence.latitude, matchedFence.longitude, 16);
              return;
            }
            var matchedEmp = (state.mapFeed.employees || []).find(function (emp) { return (emp.name || '').toLowerCase().indexOf(q.toLowerCase()) >= 0 && emp.latitude && emp.longitude; });
            if (matchedEmp) {
              if (state.interactiveMap) state.interactiveMap.panTo(matchedEmp.latitude, matchedEmp.longitude, 16);
              return;
            }
            // Forward Geocode via Nominatim
            toast('Searching location: ' + q + '…');
            fetchForwardGeocode(q).then(function (res) {
              if (res && state.interactiveMap) {
                state.interactiveMap.panTo(res.lat, res.lng, 15);
                toast('Found: ' + res.name);
              } else {
                toast('No location found for "' + q + '"', true);
              }
            });
          }
        };
      }

      var deptSel = body.querySelector('#haa-map-dept');
      if (deptSel) {
        deptSel.onchange = function () {
          state.deptFilter = deptSel.value;
          if (state.interactiveMap) state.interactiveMap.setDept(deptSel.value);
        };
      }

      var refBtn = body.querySelector('#haa-map-refresh');
      if (refBtn) {
        refBtn.onclick = function () {
          refBtn.disabled = true;
          refBtn.textContent = 'Refreshing…';
          api('/api/attendance/map-feed').then(function (d) {
            state.mapFeed = d || { fences: state.fences, employees: [] };
            render();
          }).catch(function (e) { toast(e.message, true); render(); });
        };
      }
    }
    var host = body.querySelector('#haa-picker');
    var gotos = body.querySelectorAll('[data-goto-tab]');
    for (var gt = 0; gt < gotos.length; gt++) {
      (function (a) {
        a.onclick = function (e) { e.preventDefault(); state.tab = a.getAttribute('data-goto-tab'); render(); };
      })(gotos[gt]);
    }
    if (body.querySelector('#haa-net-card')) wireNetworks(body);
    var depSave = body.querySelector('#haa-dep-save');
    if (depSave) {
      depSave.onclick = function () {
        var errEl = body.querySelector('#haa-dep-err');
        var toRaw = String(body.querySelector('#haa-dep-timeout').value || '').trim();
        var wnRaw = String(body.querySelector('#haa-dep-warn').value || '').trim();
        var to = Number(toRaw), wn = Number(wnRaw);
        if (!/^\d+$/.test(toRaw) || to < 1 || to > 240) { errEl.textContent = 'Minutes outside: a whole number from 1 to 240.'; return; }
        if (!/^\d+$/.test(wnRaw) || wn < 5 || wn > 120) { errEl.textContent = 'Warning countdown: a whole number of seconds from 5 to 120.'; return; }
        errEl.textContent = '';
        depSave.disabled = true;
        depSave.textContent = 'Saving…';
        api('/api/attendance/departure-policy', {
          method: 'POST',
          body: JSON.stringify({
            enabled: !!body.querySelector('#haa-dep-enabled').checked,
            timeout_minutes: to,
            warning_seconds: wn,
            warning_sound: !!body.querySelector('#haa-dep-sound').checked,
            recheckin_requires_approval: !!body.querySelector('#haa-dep-recheck').checked
          })
        }).then(function (p) {
          depSave.disabled = false;
          depSave.textContent = 'Save departure policy';
          state.departurePolicy = p;
          toast('Departure policy saved');
        }).catch(function (e) {
          depSave.disabled = false;
          depSave.textContent = 'Save departure policy';
          errEl.textContent = e.message;
          toast(e.message, true);
        });
      };
    }
    if (host) {
      var latEl = body.querySelector('#haa-f-lat'), lngEl = body.querySelector('#haa-f-lng');
      // Seed from an existing fence so a second office starts near the first,
      // not in the middle of the country.
      var editingFence = state.editingFenceId == null ? null : state.fences.find(function (f) {
        return String(f.id) === String(state.editingFenceId);
      });
      var seed = editingFence || state.fences[0];
      state.picker = createPicker(host, {
        lat: seed ? seed.latitude : null,
        lng: seed ? seed.longitude : null,
        radius: parseInt(val('haa-f-rad'), 10) || 200,
        height: 400,
        onChange: function (la, ln) {
          // 6 dp ~= 0.1 m. The old free-text field let "13.4" through, which is
          // 11 km of latitude.
          if (latEl) latEl.value = la.toFixed(6);
          if (lngEl) lngEl.value = ln.toFixed(6);
        }
      });
      var radEl = body.querySelector('#haa-f-rad');
      if (radEl) radEl.oninput = function () {
        state.picker.setRadius(parseInt(radEl.value, 10) || 0);
      };

      function fillFenceForm(fence) {
        body.querySelector('#haa-f-name').value = fence.name || '';
        body.querySelector('#haa-f-rad').value = fence.radiusMeters || fence.radius_meters || 200;
        body.querySelector('#haa-f-lat').value = fence.latitude != null ? fence.latitude : '';
        body.querySelector('#haa-f-lng').value = fence.longitude != null ? fence.longitude : '';
        state.picker.setCentre(fence.latitude, fence.longitude, 17);
        state.picker.setRadius(fence.radiusMeters || fence.radius_meters || 200);
        body.querySelector('#haa-f-add').textContent = 'Update location';
        body.querySelector('#haa-f-cancel').style.display = '';
      }

      function clearFenceForm() {
        state.editingFenceId = null;
        body.querySelector('#haa-f-name').value = '';
        body.querySelector('#haa-f-rad').value = '200';
        body.querySelector('#haa-f-add').textContent = 'Add location';
        body.querySelector('#haa-f-cancel').style.display = 'none';
        state.picker.setRadius(200);
        if (seed) {
          state.picker.setCentre(seed.latitude, seed.longitude, 17);
        } else {
          body.querySelector('#haa-f-lat').value = '';
          body.querySelector('#haa-f-lng').value = '';
        }
      }

      if (editingFence) fillFenceForm(editingFence);

      [latEl, lngEl].forEach(function (coordEl) {
        if (!coordEl) return;
        coordEl.onchange = function () {
          var latRaw = val('haa-f-lat'), lngRaw = val('haa-f-lng');
          var lat = Number(latRaw), lng = Number(lngRaw);
          if (latRaw && lngRaw && isFinite(lat) && isFinite(lng) &&
              lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
            state.picker.setCentre(lat, lng, 17);
          }
        };
      });

      var cancelEdit = body.querySelector('#haa-f-cancel');
      if (cancelEdit) cancelEdit.onclick = clearFenceForm;

      body.querySelectorAll('[data-edit-fence]').forEach(function (button) {
        button.onclick = function () {
          var id = button.getAttribute('data-edit-fence');
          var fence = state.fences.find(function (f) { return String(f.id) === String(id); });
          if (!fence) return toast('Could not find that office location. Refresh and try again.', true);
          state.editingFenceId = fence.id;
          fillFenceForm(fence);
        };
      });
    }

    var add = body.querySelector('#haa-f-add');
    if (add) add.onclick = function () {
      var name = val('haa-f-name');
      var latRaw = val('haa-f-lat'), lngRaw = val('haa-f-lng'), radRaw = val('haa-f-rad');
      var lat = Number(latRaw), lng = Number(lngRaw), rad = Number(radRaw);
      if (!name) return toast('Give the location a name', true);
      if (!latRaw || !lngRaw || !isFinite(lat) || !isFinite(lng) ||
          lat < -90 || lat > 90 || lng < -180 || lng > 180) {
        return toast('Enter valid coordinates or place the centre on the map', true);
      }
      if (!/^\d+$/.test(radRaw) || rad < 20) return toast('Radius must be a whole number of at least 20 metres', true);

      var editingId = state.editingFenceId;
      add.disabled = true;
      add.textContent = editingId == null ? 'Adding…' : 'Updating…';
      api(editingId == null ? '/api/attendance/geofences' : '/api/attendance/geofences/' + encodeURIComponent(editingId), {
        method: editingId == null ? 'POST' : 'PUT',
        body: JSON.stringify({
          name: name,
          latitude: Number(lat.toFixed(6)), longitude: Number(lng.toFixed(6)),
          radiusMeters: rad, radius_meters: rad
        })
      }).then(function () {
        state.editingFenceId = null;
        toast(editingId == null ? 'Location added' : 'Location updated');
        loadAll();
      }).catch(function (e) {
        add.disabled = false;
        add.textContent = state.editingFenceId == null ? 'Add location' : 'Update location';
        toast(e.message, true);
      });
    };

    var here = body.querySelector('#haa-f-here');
    if (here) here.onclick = function () {
      if (!navigator.geolocation) return toast('This browser has no geolocation', true);
      var idle = 'Use my current position';
      here.disabled = true; here.textContent = 'Locating…';

      function place(fix) {
        if (state.picker) {
          state.picker.setCentre(fix.latitude, fix.longitude,
                                 zoomForAccuracy(fix.accuracy), fix.accuracy);
        }
      }

      locateBest(function (fix) {
        // Each refinement moves the pin and tightens the accuracy ring, so the
        // wait reads as the fix improving rather than as the button hanging.
        here.textContent = 'Locating… ±' + Math.round(fix.accuracy) + ' m';
        place(fix);
      }).then(function (fix) {
        here.disabled = false; here.textContent = idle;
        place(fix);
        if (fix.accuracy > 100) {
          toast('Best fix in ' + (GEO_MAX_WAIT_MS / 1000) + ' s was only ±' +
                Math.round(fix.accuracy) + ' m — this device has no GPS, so click ' +
                'the exact spot on the map', true);
        } else {
          toast('Placed at your position (±' + Math.round(fix.accuracy) + ' m)');
        }
      }).catch(function () {
        here.disabled = false; here.textContent = idle;
        toast('Could not read your position — click the map instead', true);
      });
    };

    body.querySelectorAll('[data-edit-shift]').forEach(function (btn) {
      btn.onclick = function () {
        var id = Number(btn.getAttribute('data-edit-shift'));
        var shift = state.shifts.find(function (s) { return Number(s.id) === id; });
        if (!shift) return;
        state.editingShiftId = id;
        var set = function (id, value) { var el = body.querySelector('#' + id); if (el) el.value = value == null ? '' : value; };
        set('haa-s-name', shift.name);
        set('haa-s-start', String(shift.startTime || shift.start_time || '09:00').slice(0, 5));
        set('haa-s-end', String(shift.endTime || shift.end_time || '18:00').slice(0, 5));
        set('haa-s-grace', shift.graceMinutes != null ? shift.graceMinutes : (shift.grace_minutes != null ? shift.grace_minutes : 15));
        set('haa-s-ot', (shift.overtimeAfterMinutes != null ? shift.overtimeAfterMinutes : shift.overtime_after_minutes || 540) / 60);
        var night = body.querySelector('#haa-s-night');
        if (night) night.checked = !!(shift.isNightShift != null ? shift.isNightShift : shift.is_night_shift);
        var add = body.querySelector('#haa-s-add');
        if (add) add.textContent = 'Update shift';
        var nameInput = body.querySelector('#haa-s-name');
        if (nameInput) { nameInput.scrollIntoView({ block: 'center' }); nameInput.focus(); }
      };
    });

    var sAdd = body.querySelector('#haa-s-add');
    if (sAdd) sAdd.onclick = function () {
      var name = val('haa-s-name');
      if (!name) return toast('Shift name is required', true);
      var otH = parseFloat(val('haa-s-ot')); if (isNaN(otH)) otH = 9;
      var editingId = state.editingShiftId;
      api(editingId ? '/api/shifts/' + editingId : '/api/shifts', {
        method: editingId ? 'PUT' : 'POST',
        body: JSON.stringify({
          name: name,
          startTime: val('haa-s-start') || '09:00', start_time: val('haa-s-start') || '09:00',
          endTime: val('haa-s-end') || '18:00', end_time: val('haa-s-end') || '18:00',
          graceMinutes: Math.max(0, Math.min(240, parseInt(val('haa-s-grace'), 10) || 0)),
          grace_minutes: Math.max(0, Math.min(240, parseInt(val('haa-s-grace'), 10) || 0)),
          overtimeAfterMinutes: Math.round(otH * 60), overtime_after_minutes: Math.round(otH * 60),
          isNightShift: !!(body.querySelector('#haa-s-night') || {}).checked
        })
      }).then(function () { toast(editingId ? 'Shift updated' : 'Shift created'); state.editingShiftId = null; sAdd.textContent = 'Create shift'; loadAll(); })
        .catch(function (e) { toast(e.message, true); });
    };

    // Night shift: tick automatically when the end is earlier than the start.
    var sStart = body.querySelector('#haa-s-start'), sEnd = body.querySelector('#haa-s-end'), sNight = body.querySelector('#haa-s-night');
    if (sStart && sEnd && sNight) {
      var autoNight = function () { if (sStart.value && sEnd.value) sNight.checked = sEnd.value <= sStart.value; };
      sStart.addEventListener('change', autoNight);
      sEnd.addEventListener('change', autoNight);
    }
    // Per-shift Night shift toggle — saves straight away.
    body.querySelectorAll('[data-night-shift]').forEach(function (cb) {
      cb.addEventListener('change', function () {
        var on = cb.checked;
        cb.disabled = true;
        api('/api/shifts/' + cb.getAttribute('data-night-shift'), {
          method: 'PUT', body: JSON.stringify({ isNightShift: on })
        }).then(function () {
          toast(on ? 'Marked as a night shift — check-out after midnight now closes the session' : 'No longer a night shift');
          loadAll();
        }).catch(function (e) { cb.checked = !on; cb.disabled = false; toast(e.message, true); });
      });
    });

    bindRosterCombobox(body, 'haa-a-email');

    bindAsgPager(body);

    body.querySelectorAll('#haa-asg-tbl tr[data-assignment-row]').forEach(bindAssignmentRowEvents);

    var aAdd = body.querySelector('#haa-a-add');
    if (aAdd) aAdd.onclick = function () {
      var email = val('haa-a-email'), from = val('haa-a-from'), to = val('haa-a-to');
      var shiftId = parseInt(val('haa-a-shift'), 10);
      var tz = val('haa-a-tz') || 'IST';
      if (!email || !from || !shiftId) return toast('Employee, shift and start date are required', true);
      if (to && to < from) return toast('The end date cannot be before the start date', true);
      aAdd.disabled = true;
      aAdd.textContent = 'Assigning…';
      api('/api/shift-assignments', {
        method: 'POST',
        body: JSON.stringify({
          email: email, shift: shiftId, shiftId: shiftId,
          effectiveFrom: from, effective_from: from,
          effectiveTo: to || null, effective_to: to || null,
          timezone: tz
        })
      }).then(function () {
        toast('Shift assigned');
        loadAll();
      }).catch(function (e) {
        aAdd.disabled = false;
        aAdd.textContent = 'Assign';
        toast(e.message, true);
      });
    };

    function bindDelete(attr, url, label) {
      var els = body.querySelectorAll('[' + attr + ']');
      for (var i = 0; i < els.length; i++) {
        (function (el) {
          el.onclick = function () {
            if (!window.confirm('Delete this ' + label + '?')) return;
            api(url + el.getAttribute(attr), { method: 'DELETE' })
              .then(function () { toast(label + ' deleted'); loadAll(); })
              .catch(function (e) { toast(e.message, true); });
          };
        })(els[i]);
      }
    }
    bindDelete('data-del-fence', '/api/attendance/geofences/', 'location');
    bindDelete('data-del-shift', '/api/shifts/', 'shift');
    bindDelete('data-del-asg', '/api/shift-assignments/', 'assignment');
    function decide(attr, decision) {
      var els = body.querySelectorAll('[' + attr + ']');
      for (var i = 0; i < els.length; i++) {
        (function (el) {
          el.onclick = function () {
            el.disabled = true;
            api('/api/attendance/location-reviews', {
              method: 'POST',
              body: JSON.stringify({ id: parseInt(el.getAttribute(attr), 10), decision: decision })
            }).then(function () { toast('Check-in ' + decision.toLowerCase()); loadAll(); })
              .catch(function (e) { el.disabled = false; toast(e.message, true); });
          };
        })(els[i]);
      }
    }
    decide('data-ok', 'Approved');
    decide('data-no', 'Rejected');

    function decideHome(attr, decision) {
      var els = body.querySelectorAll('[' + attr + ']');
      for (var i = 0; i < els.length; i++) {
        (function (el) {
          el.onclick = function () {
            el.disabled = true;
            api('/api/attendance/home-locations/review', {
              method: 'POST',
              body: JSON.stringify({ id: parseInt(el.getAttribute(attr), 10), decision: decision })
            }).then(function () {
              toast('Home address ' + decision.toLowerCase());
              loadAll();
            }).catch(function (e) { el.disabled = false; toast(e.message, true); });
          };
        })(els[i]);
      }
    }
    decideHome('data-home-ok', 'Approved');
    decideHome('data-home-no', 'Rejected');

    function decideChange(attr, decision) {
      body.querySelectorAll('[' + attr + ']').forEach(function (el) {
        el.onclick = function () {
          var id = el.getAttribute(attr);
          var noteEl = body.querySelector('[data-hc-note="' + id + '"]');
          el.disabled = true;
          api('/api/attendance/home-locations/changes/' + id + '/decide', {
            method: 'POST',
            body: JSON.stringify({ decision: decision, note: noteEl ? noteEl.value : '' })
          }).then(function () {
            toast('Home location change ' + decision.toLowerCase());
            loadAll();
          }).catch(function (e) { el.disabled = false; toast(e.message, true); });
        };
      });
    }
    decideChange('data-hc-ok', 'Approved');
    decideChange('data-hc-no', 'Rejected');
    body.querySelectorAll('[data-home-filter]').forEach(function (el) {
      el.onclick = function () { state.homeFilter = el.getAttribute('data-home-filter'); render(); };
    });

    /* ── work arrangements ─────────────────────────────────────────────── */
    bindRosterCombobox(body, 'haa-wa-email');
    var kind = body.querySelector('#haa-wa-kind');
    if (kind) {
      var hybridBox = body.querySelector('#haa-wa-hybrid');
      var syncKind = function () {
        hybridBox.style.display = kind.value === 'hybrid' ? '' : 'none';
      };
      kind.onchange = syncKind;
      syncKind();

      // Default "effective from" to today rather than leaving it blank: an
      // empty date reads as "no opinion", and the server would silently pick
      // today anyway. Showing the date it will actually use is honest.
      var fromEl = body.querySelector('#haa-wa-from');
      if (fromEl && !fromEl.value) {
        var n = new Date();
        fromEl.value = n.getFullYear() + '-' +
          String(n.getMonth() + 1).padStart(2, '0') + '-' +
          String(n.getDate()).padStart(2, '0');
      }
    }

    var save = body.querySelector('#haa-wa-save');
    if (save) save.onclick = function () {
      var emailEl = body.querySelector('#haa-wa-email');
      var email = (emailEl.value || '').trim();
      if (!email) {
        return toast(body.querySelector('#haa-wa-email-search')
          ? 'Select an employee' : 'Employee email is required', true);
      }
      // Carry the name across so the table reads "Ravi Kumar", not a bare
      // address. Only the roster knows it; the arrangement row does not.
      var picked = null;
      for (var r = 0; r < state.roster.length; r++) {
        if (state.roster[r].email === email) { picked = state.roster[r]; break; }
      }
      var which = body.querySelector('#haa-wa-kind').value;

      var days = [];
      var boxes = body.querySelectorAll('.haa-wa-day');
      for (var i = 0; i < boxes.length; i++) if (boxes[i].checked) days.push(boxes[i].value);
      var perWeek = parseInt(body.querySelector('#haa-wa-perweek').value, 10) || 0;

      // Catch the useless-hybrid case here as well as server-side: a round trip
      // to be told "pick something" is worse than being told before sending.
      if (which === 'hybrid' && !days.length && perWeek < 1) {
        return toast('Tick the remote days, or set how many days a week', true);
      }

      save.disabled = true;
      api('/api/attendance/arrangements', {
        method: 'POST',
        body: JSON.stringify({
          email: email,
          employee: picked ? picked.name : '',
          arrangement: which,
          remoteWeekdays: days,
          remoteDaysPerWeek: perWeek,
          effectiveFrom: body.querySelector('#haa-wa-from').value || null,
          notes: (body.querySelector('#haa-wa-note').value || '').trim()
        })
      }).then(function () {
        toast('Work arrangement saved');
        loadAll();
      }).catch(function (e) {
        save.disabled = false;
        toast(e.message, true);
      });
    };

    var hist = body.querySelectorAll('[data-arr-hist]');
    for (var h = 0; h < hist.length; h++) {
      (function (el) {
        el.onclick = function () {
          var em = el.getAttribute('data-arr-hist');
          api('/api/attendance/arrangements?email=' + encodeURIComponent(em))
            .then(function (rows) { showArrangementHistory(em, rows || []); })
            .catch(function (e) { toast(e.message, true); });
        };
      })(hist[h]);
    }

    var dels = body.querySelectorAll('[data-arr-del]');
    for (var d = 0; d < dels.length; d++) {
      (function (el) {
        el.onclick = function () {
          if (!window.confirm(
            'Delete this arrangement?\n\nThe one it replaced becomes current again. ' +
            'Use this to undo a mistake — to record a genuine change, save a new ' +
            'arrangement instead so the history is kept.')) return;
          el.disabled = true;
          api('/api/attendance/arrangements/' + el.getAttribute('data-arr-del'),
              { method: 'DELETE' })
            .then(function () { toast('Arrangement deleted'); loadAll(); })
            .catch(function (e) { el.disabled = false; toast(e.message, true); });
        };
      })(dels[d]);
    }
  }

  /* Full effective-dated history for one employee. Worth its own view: the
   * table shows only what is in force today, and "why was this check-in
   * allowed in March?" is answerable only from the row that applied then. */
  function showArrangementHistory(email, rows) {
    var back = document.createElement('div');
    // Same root class as the settings panel: this dialog renders .haa-tbl /
    // .haa-empty / .haa-btn markup and reads the panel's colour tokens, and
    // both are defined on .haa-back. As a bare div it got neither — no table
    // styling, and every var() falling back to inherited app colours on a
    // surface that is not the app's.
    back.className = 'haa-back';
    back.setAttribute('style', 'padding:20px');
    var body = rows.length ? rows.map(function (a) {
      return '<tr><td>' + esc(a.effectiveFrom || '—') + '</td>' +
        '<td>' + esc(a.effectiveTo || 'current') + '</td>' +
        '<td>' + arrangementPill(a.arrangement) + '</td>' +
        '<td style="font-size:13px">' + describeArrangement(a) + '</td>' +
        '<td style="font-size:12px;color:var(--haa-muted)">' + esc(a.notes || '') +
        (a.createdBy ? '<div>set by ' + esc(a.createdBy) + '</div>' : '') + '</td></tr>';
    }).join('') : '';

    back.innerHTML =
      '<div style="background:var(--haa-surface);color:var(--haa-text);border-radius:12px;' +
      'padding:20px;max-width:760px;width:100%;max-height:80vh;overflow:auto;' +
      'box-shadow:0 24px 70px rgba(0,0,0,.3);font-family:\'Segoe UI\',Arial,sans-serif">' +
      '<div style="font-weight:700;margin-bottom:4px">Work arrangement history</div>' +
      '<div style="font-size:12px;color:var(--haa-muted);margin-bottom:14px">' + esc(email) + '</div>' +
      (body
        ? '<table class="haa-tbl"><thead><tr><th>From</th><th>Until</th><th>Arrangement</th>' +
          '<th>Remote entitlement</th><th>Note</th></tr></thead><tbody>' + body + '</tbody></table>'
        : '<div class="haa-empty">No arrangement has ever been set for this employee.</div>') +
      '<div style="margin-top:16px;text-align:right">' +
      '<button class="haa-btn sec" id="haa-hist-close">Close</button></div></div>';

    document.body.appendChild(back);
    function shut() { if (back.parentNode) back.parentNode.removeChild(back); }
    back.querySelector('#haa-hist-close').onclick = shut;
    back.addEventListener('click', function (e) { if (e.target === back) shut(); });
  }

  /* ── open / close ────────────────────────────────────────────────────── */
  /* tab is optional: notifications deep-link straight to e.g. 'reviews'. */
  function open(tab) {
    if (!canAccessAttendanceSettings()) return;
    if (tab === 'geofence' || tab === 'departure' || tab === 'networks') tab = 'network';
    if (typeof tab === 'string' && tab) state.tab = tab;
    if (document.getElementById(OVERLAY_ID)) { render(); return; }
    injectStyle();
    var back = document.createElement('div');
    back.id = OVERLAY_ID;
    back.className = 'haa-back';
    back.innerHTML =
      '<div class="haa-panel" style="max-width:1100px;width:96vw;">' +
      '<div class="haa-head"><div class="haa-title">Attendance Administration & Live Map</div>' +
      '<button class="haa-btn sec" id="haa-close">Close</button></div>' +
      '<div class="haa-tabs">' +
      '<button class="haa-tab on" data-tab="live_map">🗺️ Live Map & Heatmap</button>' +
      '<button class="haa-tab" data-tab="fences">Office Locations</button>' +
      '<button class="haa-tab" data-tab="network">Auto Check-out &amp; Network</button>' +
      '<button class="haa-tab" data-tab="shifts">Shifts</button>' +
      '<button class="haa-tab" data-tab="reviews">Off-site Approvals</button>' +
      '<button class="haa-tab" data-tab="arrangements">Work Arrangements</button>' +
      '<button class="haa-tab" data-tab="recalc">Recalculate Hours</button>' +
      '</div><div class="haa-body"></div></div>';
    document.body.appendChild(back);

    back.querySelector('#haa-close').onclick = close;
    back.addEventListener('click', function (e) { if (e.target === back) close(); });
    var tabs = back.querySelectorAll('.haa-tab');
    for (var i = 0; i < tabs.length; i++) {
      (function (t) {
        t.onclick = function () { state.tab = t.getAttribute('data-tab'); render(); };
      })(tabs[i]);
    }
    loadAll();
  }
  function close() {
    var el = document.getElementById(OVERLAY_ID);
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }
  window.__hrmsOpenAttendanceAdmin = open;

  /* ── mount ───────────────────────────────────────────────────────────── */
  function onAttendancePage() {
    return /check-?in/i.test(location.pathname + location.hash);
  }

  /* The shared can() fails OPEN while permissions are still loading (or if
     loading failed), which is right for ordinary page content but showed this
     admin-only button to every role — Recruiters and Employees included — until
     the real set arrived. An admin control waits for a confirmed answer. */
  function permsConfirmed() {
    try { return !!(window.__hrmsPerms && window.__hrmsPerms()); } catch (_) { return false; }
  }

  function canAccessAttendanceSettings() {
    if (!permsConfirmed()) return false;
    try {
      var role = localStorage.getItem('hrms_role_name') || '';
      return role === 'Super Admin' || role === 'HR Manager' || role === 'HR Executive' || role =='Manager';
    } catch (_) {
      return false;
    }
  }

  function mount() {
    var existing = document.getElementById(BTN_ID);
    if (!onAttendancePage() || !canAccessAttendanceSettings()) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      close();
      return;
    }
    if (existing) {
      if (existing.getAttribute('data-home') === 'anchored') return;
      var home = findAnchor();
      if (home && home.parentNode) {
        home.parentNode.insertBefore(existing, home.nextSibling);
        existing.setAttribute('data-home', 'anchored');
      }
      return;
    }
    injectStyle();
    var btn = document.createElement('button');
    btn.id = BTN_ID;
    btn.type = 'button';
    btn.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5">' +
      '<circle cx="8" cy="7" r="2.2"/><path d="M8 1.5c2.5 0 4.5 2 4.5 4.5 0 3.2-4.5 8.5-4.5 8.5S3.5 9.2 3.5 6c0-2.5 2-4.5 4.5-4.5z"/>' +
      '</svg>Attendance Settings';
    btn.onclick = function (e) { e.stopPropagation(); open(); };

    var anchor = findAnchor();
    if (anchor && anchor.parentNode) {
      anchor.parentNode.insertBefore(btn, anchor.nextSibling);
      btn.setAttribute('data-home', 'anchored');
      return;
    }
    var card = document.querySelector('.page-header, .card');
    if (card) card.appendChild(btn);
  }

  /* Sit next to the page's own Filters control when there is one — same idea
     as the KPI button on the recruitment screens. */
  function findAnchor() {
    var buttons = document.querySelectorAll('button');
    for (var i = 0; i < buttons.length; i++) {
      var label = (buttons[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (buttons[i].id !== BTN_ID && label === 'Filters') return buttons[i];
    }
    return null;
  }

  var themeObserverAttached = false;
  function setupThemeSync() {
    if (themeObserverAttached) return;
    themeObserverAttached = true;

    function onThemeChange() {
      var isDark = isDarkTheme();
      if (state.basemap === 'streets' || state.basemap === 'dark' || state.basemap === 'auto') {
        state.basemap = isDark ? 'dark' : 'streets';
      }
      if (state.interactiveMap) {
        if (state.interactiveMap.setBasemap && (state.basemap === 'streets' || state.basemap === 'dark' || state.basemap === 'auto')) {
          state.interactiveMap.setBasemap(state.basemap);
        } else if (state.interactiveMap.refresh) {
          state.interactiveMap.refresh();
        }
      }
      if (state.picker && state.picker.redraw) {
        state.picker.redraw();
      }
      if (document.getElementById(OVERLAY_ID) && (state.tab === 'fences' || state.tab === 'reviews' || state.tab === 'homes')) {
        render();
      }
    }

    if (window.MutationObserver) {
      var observer = new MutationObserver(function (muts) {
        for (var i = 0; i < muts.length; i++) {
          if (muts[i].attributeName === 'data-theme' || muts[i].attributeName === 'data-theme-choice') {
            onThemeChange();
            break;
          }
        }
      });
      observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-theme-choice'] });
    }

    if (window.matchMedia) {
      var mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) {
        mq.addEventListener('change', onThemeChange);
      } else if (mq.addListener) {
        mq.addListener(onThemeChange);
      }
    }
  }

  function boot() {
    setupThemeSync();
    mount();
    var pending = false;
    new MutationObserver(function () {
      if (pending) return;
      pending = true;
      requestAnimationFrame(function () { pending = false; mount(); });
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('popstate', mount);
    window.addEventListener('hrmsPermsLoaded', mount);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();

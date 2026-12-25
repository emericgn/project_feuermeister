const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function createHarness({ initialZoom = 12, spots = [] } = {}) {
    function makeClassList(initial = []) {
        const set = new Set(initial);
        return {
            add: (...cls) => cls.forEach((c) => set.add(c)),
            remove: (...cls) => cls.forEach((c) => set.delete(c)),
            toggle: (c) => (set.has(c) ? (set.delete(c), false) : (set.add(c), true)),
            contains: (c) => set.has(c),
        };
    }

    function makeEl(id, initialClasses = []) {
        const listeners = {};
        let _innerHTML = '';
        return {
            id,
            classList: makeClassList(initialClasses),
            dataset: {},
            style: {},
            children: [],
            value: '',
            min: '',
            max: '',
            get innerHTML() {
                return _innerHTML;
            },
            set innerHTML(val) {
                _innerHTML = val;
                this.children = [];
            },
            innerText: '',
            addEventListener: (ev, fn) => {
                (listeners[ev] ||= []).push(fn);
            },
            click: () => Promise.all((listeners.click || []).map((fn) => fn({ target: null }))),
            dispatch: (ev, eventObj = {}) => Promise.all((listeners[ev] || []).map((fn) => fn(eventObj))),
            appendChild: function (child) {
                this.children.push(child);
                return child;
            },
            querySelector: () => ({ addEventListener: () => {} }),
        };
    }

    const elements = {
        'loading-indicator': makeEl('loading-indicator', ['hidden']),
        'date-picker': makeEl('date-picker'),
        'apply-weather-filter': makeEl('apply-weather-filter'),
        'toggle-map': makeEl('toggle-map', ['active']),
        'toggle-list': makeEl('toggle-list'),
        'map-container': makeEl('map-container', ['active']),
        'list-container': makeEl('list-container'),
        'list-items': makeEl('list-items'),
        'filters-panel': makeEl('filters-panel'),
        'filters-toggle': makeEl('filters-toggle'),
        'filters-toggle-icon': makeEl('filters-toggle-icon'),
    };

    const filterButtons = [
        'roof',
        'wood',
        'grate',
        'mountain',
        'snow_none',
        'snow_some',
        'weather_sunny',
        'weather_cloudy',
    ].map((filterName) => {
        const btn = makeEl(`filter-${filterName}`);
        btn.dataset.filter = filterName;
        btn.click = () => btn.dispatch('click', { target: btn });
        return btn;
    });

    let zoom = initialZoom;
    let renderedMarkers = [];
    let boundsFilter = () => true;
    const mapListeners = {};
    const timers = new Map();

    const mapObj = {
        fitBounds: () => {},
        invalidateSize: () => {},
        getZoom: () => zoom,
        getBounds: () => ({
            contains: ([lat, lon]) => boundsFilter(lat, lon),
        }),
        on: (ev, fn) => {
            (mapListeners[ev] ||= []).push(fn);
        },
    };

    const context = {
        console,
        setTimeout: (fn, ms) => {
            const id = Symbol('timer');
            timers.set(id, { fn, ms });
            return id;
        },
        clearTimeout: (id) => {
            timers.delete(id);
        },
        Date,
        Math,
        JSON,
        document: {
            getElementById: (id) => elements[id] || makeEl(id),
            querySelectorAll: (selector) => (selector === '.filter-btn' ? filterButtons : []),
            querySelector: (selector) => {
                const match = selector.match(/\[data-filter="([^"]+)"\]/);
                return match ? filterButtons.find((b) => b.dataset.filter === match[1]) || null : null;
            },
            createElement: (tag) => makeEl(tag),
        },
        L: {
            map: () => mapObj,
            tileLayer: () => ({ addTo: () => {} }),
            layerGroup: () => ({
                addTo: () => ({
                    clearLayers: () => {
                        renderedMarkers = [];
                    },
                    _add: (marker) => renderedMarkers.push(marker),
                }),
            }),
            divIcon: (opts) => opts,
            marker: (latlng, opts) => ({
                latlng,
                opts,
                addTo: (layer) => {
                    layer._add({ latlng, opts });
                    return { on: () => {} };
                },
            }),
        },
        fetch: async (url) => {
            if (url === 'spots.json') {
                return { ok: true, json: async () => spots };
            }
            const date = elements['date-picker'].value;
            // Parse requested latitudes so multi-spot batch responses match the requested spots.
            const urlObj = new URL(url);
            const lats = urlObj.searchParams.get('latitude').split(',').map(Number);
            const payloads = lats.map((lat) => {
                const spot = spots.find((s) => s.lat === lat);
                const snowDepth = spot?._mockWeather?.snowDepthMeters ?? 0;
                const wmo = spot?._mockWeather?.weathercode ?? 0;
                return {
                    hourly: { time: [`${date}T12:00`], snow_depth: [snowDepth] },
                    daily: { time: [date], weathercode: [wmo] },
                };
            });
            return {
                ok: true,
                json: async () => (payloads.length === 1 ? payloads[0] : payloads),
            };
        },
    };

    const appSource = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
    vm.runInNewContext(appSource, context);

    return {
        elements,
        filterButton: (name) => filterButtons.find((b) => b.dataset.filter === name),
        setZoom: (newZoom) => {
            zoom = newZoom;
        },
        setBoundsFilter: (fn) => {
            boundsFilter = fn;
        },
        getRenderedMarkers: () => renderedMarkers,
        getListItems: () => elements['list-items'].children,
        flushLoad: () => new Promise((resolve) => global.setTimeout(resolve, 0)),
        triggerMoveEnd: async () => {
            for (const fn of mapListeners.moveend || []) {
                fn();
            }
            for (const [id, timer] of Array.from(timers.entries())) {
                timers.delete(id);
                await timer.fn();
            }
        },
    };
}

test('switching to List View preserves active snow and weather filters', async () => {
    const spots = [
        {
            id: 1,
            lat: 46.5,
            lon: 7.5,
            tags: { amenity: 'bbq', name: 'Sunny Dry Spot', covered: 'yes' },
            _mockWeather: { snowDepthMeters: 0, weathercode: 0 },
        },
        {
            id: 2,
            lat: 46.6,
            lon: 7.6,
            tags: { amenity: 'bbq', name: 'Cloudy Dry Spot', covered: 'yes' },
            _mockWeather: { snowDepthMeters: 0, weathercode: 3 },
        },
        {
            id: 3,
            lat: 46.7,
            lon: 7.7,
            tags: { amenity: 'bbq', name: 'Snowy Sunny Spot', covered: 'yes' },
            _mockWeather: { snowDepthMeters: 0.3, weathercode: 0 },
        },
    ];

    const h = createHarness({ initialZoom: 12, spots });
    await h.flushLoad();

    await h.filterButton('snow_none').click();
    await h.filterButton('weather_sunny').click();
    await h.elements['apply-weather-filter'].click();

    assert.equal(h.getRenderedMarkers().length, 1);
    assert.deepEqual(Array.from(h.getRenderedMarkers()[0].latlng), [46.5, 7.5]);

    // Switching to List View must show the same single filtered spot, not all 3 spots.
    await h.elements['toggle-list'].click();
    assert.equal(h.getListItems().length, 1);
    assert.match(h.getListItems()[0].innerHTML, /Sunny Dry Spot/);
});

test('List View updates on filter/moveend below zoom 10 without rendering hidden map markers', async () => {
    const spots = [
        { id: 1, lat: 46.5, lon: 7.5, tags: { amenity: 'bbq', name: 'Covered Spot', covered: 'yes' } },
        { id: 2, lat: 46.6, lon: 7.6, tags: { amenity: 'bbq', name: 'Open Spot', covered: 'no' } },
    ];

    const h = createHarness({ initialZoom: 7, spots });
    await h.flushLoad();

    // Switch to List View while zoomed out (< 10).
    await h.elements['toggle-list'].click();
    assert.equal(h.getListItems().length, 2);
    assert.equal(h.getRenderedMarkers().length, 0);

    // Toggle amenity filter in List View at zoom < 10: list updates, markers stay empty.
    await h.filterButton('roof').click();
    assert.equal(h.getListItems().length, 1);
    assert.match(h.getListItems()[0].innerHTML, /Covered Spot/);
    assert.equal(h.getRenderedMarkers().length, 0);

    // Map moveend while in List View at zoom < 10 refreshes List View without creating markers.
    h.setBoundsFilter((lat) => lat > 46.55);
    await h.triggerMoveEnd();
    assert.equal(h.getListItems().length, 0);
    assert.match(h.elements['list-items'].innerHTML, /NO MATCHING SPOTS/);
    assert.equal(h.getRenderedMarkers().length, 0);

    // Switching back to Map View at zoom < 10 keeps markers cleared.
    await h.elements['toggle-map'].click();
    assert.equal(h.getRenderedMarkers().length, 0);
});

test('switching from List View back to Map View at zoom >= 10 renders filtered markers', async () => {
    const spots = [
        { id: 1, lat: 46.5, lon: 7.5, tags: { amenity: 'bbq', name: 'Covered Spot', covered: 'yes' } },
        { id: 2, lat: 46.6, lon: 7.6, tags: { amenity: 'bbq', name: 'Open Spot', covered: 'no' } },
    ];

    const h = createHarness({ initialZoom: 11, spots });
    await h.flushLoad();

    await h.elements['toggle-list'].click();
    await h.filterButton('roof').click();
    assert.equal(h.getListItems().length, 1);

    await h.elements['toggle-map'].click();
    assert.equal(h.getRenderedMarkers().length, 1);
    assert.deepEqual(Array.from(h.getRenderedMarkers()[0].latlng), [46.5, 7.5]);
});

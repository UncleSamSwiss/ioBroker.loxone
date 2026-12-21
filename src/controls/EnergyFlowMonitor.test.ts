// The fakes are async to mimic the real adapter API, and the tests deliberately reject with
// non-Error values (a plain Miniserver response or a numeric code) because that is what lxcommunicator does.
/* eslint-disable @typescript-eslint/require-await, @typescript-eslint/only-throw-error */
import { expect } from 'chai';
import type { Loxone } from '../main';
import type { Control } from '../structure-file';
import { EnergyFlowMonitor } from './EnergyFlowMonitor';
import { Meter } from './Meter';

type Handler = (value: any) => Promise<void> | void;

// Minimal stand-in for the adapter: records what the controls do with it.
class FakeAdapter {
    public currency = 'CHF';
    public generation = 1;
    public readonly objects = new Map<string, any>();
    public readonly states = new Map<string, unknown>();
    public readonly stateWrites: string[] = [];
    public readonly commands: string[] = [];
    public readonly intervals: Array<() => void> = [];
    public readonly timeouts: Array<() => void> = [];
    public readonly listeners = new Map<string, () => void>();
    public readonly handlers = new Map<string, Array<{ name?: string; handler: Handler }>>();
    public readonly logs: Array<{ level: string; message: string }> = [];

    // Answers a command; replace in a test to simulate failures.
    public respond: (action: string) => Promise<unknown> = async action => ok(defaultValue(action));

    // If set, writing an object fails with this error.
    public failObjects?: Error;

    public readonly log = {
        silly: (message: string): void => this.record('silly', message),
        debug: (message: string): void => this.record('debug', message),
        info: (message: string): void => this.record('info', message),
        warn: (message: string): void => this.record('warn', message),
        error: (message: string): void => this.record('error', message),
    };

    public get structureGeneration(): number {
        return this.generation;
    }

    public setStructureInterval(callback: () => void): void {
        this.intervals.push(callback);
    }

    public setTimeout(callback: () => void): number {
        this.timeouts.push(callback);
        return this.timeouts.length;
    }

    public async sendCommandAsync(_uuid: string, action: string): Promise<unknown> {
        this.commands.push(action);
        return await this.respond(action);
    }

    public async updateObjectAsync(id: string, obj: any): Promise<void> {
        if (this.failObjects) {
            throw this.failObjects;
        }
        this.objects.set(id, obj);
    }

    public async updateStateObjectAsync(id: string, common: any, stateUuid: string, handler?: any): Promise<void> {
        await this.updateObjectAsync(id, { type: 'state', common, native: { uuid: stateUuid } });
        if (handler) {
            this.addStateEventHandler(stateUuid, value => handler(id, value));
        }
    }

    public async loadSubControlsAsync(): Promise<void> {
        // not needed
    }

    public addStateChangeListener(id: string, listener: () => void): void {
        this.listeners.set(id, listener);
    }

    public addStateEventHandler(uuid: string, handler: Handler, name?: string): void {
        const list = (this.handlers.get(uuid) ?? []).filter(h => !name || h.name !== name);
        list.push({ name, handler });
        this.handlers.set(uuid, list);
    }

    public async setStateAck(id: string, value: unknown): Promise<void> {
        this.states.set(id, value);
        this.stateWrites.push(id);
    }

    public convertStateToInt(value: any): number {
        return !value ? 0 : parseInt(value.toString());
    }

    public async emit(uuid: string, value: unknown): Promise<void> {
        for (const { handler } of this.handlers.get(uuid) ?? []) {
            await handler(value);
        }
    }

    public warnings(): string[] {
        return this.logs.filter(l => l.level === 'warn').map(l => l.message);
    }

    public asLoxone(): Loxone {
        return this as unknown as Loxone;
    }

    private record(level: string, message: string): void {
        this.logs.push({ level, message });
    }
}

// What a successful command returns: the parsed `{LL: {...}}` response with a JSON string as value.
function ok(value: unknown): unknown {
    return { LL: { control: 'dev/sps/io/test', value: JSON.stringify(value), Code: '200' } };
}

// Default Miniserver answers used by the tests.
function defaultValue(action: string): unknown {
    if (action.startsWith('get/')) {
        return { Import: 1, Export: 2, Production: 3, Consumption: 4, Charge: 2, Discharge: 1, Income: 5 };
    }
    if (action.startsWith('getNodeValue/')) {
        const uuids = action.split('/')[2].split(';');
        return Object.fromEntries(uuids.map((uuid, i) => [uuid, { total: i + 1, totalNeg: (i + 1) * 10 }]));
    }
    return {};
}

// Lets all pending promise continuations run.
async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await new Promise(resolve => setImmediate(resolve));
    }
}

const NODES = [
    { uuid: 'grid-1', nodeType: 'Grid', title: 'Grid', actualEfmState: 'u-act0' },
    { uuid: 'stor-1', nodeType: 'Storage', title: 'Battery' },
    {
        uuid: 'group-1',
        nodeType: 'Group',
        title: 'House',
        nodes: [{ uuid: 'load-1', nodeType: 'Load', title: 'Heat pump' }],
    },
];

function efmControl(details: Record<string, unknown> = {}): Control {
    return {
        name: 'Energy',
        type: 'EFM',
        uuidAction: 'efm-action',
        room: '',
        cat: '',
        defaultRating: 0,
        isFavorite: false,
        isSecured: false,
        details: { actualFormat: '%.3f kW', totalFormat: '%.3f kWh', nodes: NODES, ...details },
        states: { Ppwr: 'u-ppwr', Gpwr: 'u-gpwr', Spwr: 'u-spwr', actual0: 'u-act0' },
    };
}

async function loadEfm(adapter: FakeAdapter, control: Control = efmControl()): Promise<EnergyFlowMonitor> {
    const efm = new EnergyFlowMonitor(adapter.asLoxone());
    await efm.loadAsync('device', 'efm', control);
    await settle(); // the initial refresh
    return efm;
}

// Simulates a press on the "refresh" button state.
function pressRefresh(adapter: FakeAdapter): void {
    const listener = adapter.listeners.get('efm.refresh');
    expect(listener, 'refresh listener').to.be.a('function');
    listener!();
}

describe('EnergyFlowMonitor', () => {
    describe('period values', () => {
        it('writes the period values and applies the Miniserver quirks', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(adapter);

            expect(adapter.states.get('efm.day.Import')).to.equal(1);
            expect(adapter.states.get('efm.lifetime.Production')).to.equal(3);
            // Income is only valid for the current day, and in the Miniserver's currency
            expect(adapter.states.get('efm.day.Income')).to.equal(5);
            expect(adapter.objects.get('efm.day.Income').common.unit).to.equal('CHF');
            expect(adapter.states.has('efm.week.Income')).to.equal(false);
            expect(adapter.objects.get('efm.day.Import').common.unit).to.equal('kWh');
        });

        it('takes Charge/Discharge from the storage node instead of the period view', async () => {
            const adapter = new FakeAdapter();
            // the period view claims Charge=2/Discharge=1, the storage node (2nd of 4) says otherwise
            await loadEfm(adapter);

            // nodes are flattened depth first: grid-1, stor-1, group-1, load-1 -> stor-1 is #2
            expect(adapter.states.get('efm.day.Discharge')).to.equal(2);
            expect(adapter.states.get('efm.day.Charge')).to.equal(20);
            expect(adapter.states.get('efm.nodes.stor_1.day_total')).to.equal(2);
            expect(adapter.states.get('efm.nodes.load_1.week_totalNeg')).to.equal(40);
        });

        it('sums up several storage nodes instead of letting the last one win', async () => {
            const adapter = new FakeAdapter();
            const control = efmControl({
                nodes: [
                    { uuid: 'stor-1', nodeType: 'Storage', title: 'Battery 1' },
                    { uuid: 'stor-2', nodeType: 'Storage', title: 'Battery 2' },
                ],
            });
            adapter.respond = async action =>
                ok(
                    action.startsWith('getNodeValue/')
                        ? { 'stor-1': { total: 0.1, totalNeg: 5 }, 'stor-2': { total: 0.2, totalNeg: 7 } }
                        : defaultValue(action),
                );
            await loadEfm(adapter, control);

            expect(adapter.states.get('efm.day.Discharge')).to.equal(0.3); // not 0.30000000000000004
            expect(adapter.states.get('efm.day.Charge')).to.equal(12);
        });

        it('does not publish an incomplete storage sum', async () => {
            const adapter = new FakeAdapter();
            const control = efmControl({
                nodes: [
                    { uuid: 'stor-1', nodeType: 'Storage', title: 'Battery 1' },
                    { uuid: 'stor-2', nodeType: 'Storage', title: 'Battery 2' },
                ],
            });
            // the second storage is missing in the answer
            adapter.respond = async action =>
                ok(action.startsWith('getNodeValue/') ? { 'stor-1': { total: 1, totalNeg: 5 } } : defaultValue(action));
            await loadEfm(adapter, control);

            expect(adapter.states.get('efm.nodes.stor_1.day_total')).to.equal(1);
            expect(adapter.states.has('efm.day.Discharge')).to.equal(false);
            expect(adapter.states.has('efm.day.Charge')).to.equal(false);
        });

        it('splits long node lists into several commands', async () => {
            const adapter = new FakeAdapter();
            const nodes = Array.from({ length: 45 }, (_, i) => ({ uuid: `meter-${i}`, nodeType: 'Load' }));
            await loadEfm(adapter, efmControl({ nodes }));

            const dayCommands = adapter.commands.filter(c => c.startsWith('getNodeValue/day/'));
            expect(dayCommands).to.have.length(3);
            expect(dayCommands.map(c => c.split('/')[2].split(';').length)).to.deep.equal([20, 20, 5]);
            expect(adapter.states.get('efm.nodes.meter_44.day_total')).to.equal(5);
        });
    });

    describe('failure handling', () => {
        it('logs a rejection of the Miniserver readably, and warns only once', async () => {
            const adapter = new FakeAdapter();
            adapter.respond = async action => {
                if (action === 'get/day') {
                    throw { LL: { control: 'dev/sps/io/test/get/day', value: '', Code: '500' } };
                }
                return ok(defaultValue(action));
            };
            await loadEfm(adapter);

            expect(adapter.warnings()).to.have.length(1);
            expect(adapter.warnings()[0]).to.contain('get/day failed').and.to.contain('"Code":"500"');
            expect(adapter.warnings()[0]).to.not.contain('[object Object]');
            // an error code of the Miniserver doesn't stop the other views
            expect(adapter.commands).to.include('get/week');
            expect(adapter.states.get('efm.week.Import')).to.equal(1);

            // the same failure again is not a new warning
            pressRefresh(adapter);
            await settle();
            expect(adapter.warnings()).to.have.length(1);
        });

        it('gives up after the first request if the connection is unusable', async () => {
            const adapter = new FakeAdapter();
            adapter.respond = async () => {
                throw 2000; // SupportCode.WEBSOCKET_NOT_READY
            };
            await loadEfm(adapter);

            expect(adapter.commands).to.deep.equal(['get/day']);
            expect(adapter.warnings()).to.have.length(1);
            expect(adapter.warnings()[0]).to.contain('2000');

            // the next scheduled refresh tries again, but doesn't repeat the warning
            adapter.intervals[0]();
            await settle();
            expect(adapter.commands).to.deep.equal(['get/day', 'get/day']);
            expect(adapter.warnings()).to.have.length(1);
        });

        it('warns again if a command failed anew after it had worked', async () => {
            const adapter = new FakeAdapter();
            let failing = true;
            adapter.respond = async action => {
                if (failing && action === 'get/day') {
                    throw { LL: { Code: '404' } };
                }
                return ok(defaultValue(action));
            };
            await loadEfm(adapter);
            expect(adapter.warnings()).to.have.length(1);

            failing = false;
            pressRefresh(adapter);
            await settle();
            failing = true;
            pressRefresh(adapter);
            await settle();
            expect(adapter.warnings()).to.have.length(2);
        });

        it('ignores responses that are not an object', async () => {
            const adapter = new FakeAdapter();
            adapter.respond = async () => ({ LL: { control: 'x', value: 'not json', Code: '200' } });
            await loadEfm(adapter);

            expect(adapter.warnings().join('\n')).to.contain('unexpected response');
            expect(adapter.stateWrites).to.have.length(0);
        });

        it('never causes an unhandled rejection (mocha.setup.js turns those into failures)', async () => {
            const adapter = new FakeAdapter();
            // the first answer arrives, but writing the result fails (e.g. the database is gone during shutdown)
            adapter.respond = async action => {
                adapter.failObjects = new Error('DB closed');
                return ok(defaultValue(action));
            };
            await loadEfm(adapter);

            expect(adapter.warnings().join('\n')).to.contain('refresh failed: DB closed');

            // and the failed refresh doesn't block the next one
            adapter.failObjects = undefined;
            adapter.respond = async action => ok(defaultValue(action));
            pressRefresh(adapter);
            await settle();
            expect(adapter.states.get('efm.day.Import')).to.equal(1);
        });
    });

    describe('lifecycle', () => {
        it('runs only one refresh at a time', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(adapter);
            adapter.commands.length = 0;

            let release!: () => void;
            const gate = new Promise<void>(resolve => (release = resolve));
            adapter.respond = async action => {
                await gate;
                return ok(defaultValue(action));
            };

            pressRefresh(adapter);
            pressRefresh(adapter);
            adapter.intervals[0]();
            await settle();
            expect(adapter.commands).to.deep.equal(['get/day']); // only the first request, once

            release();
            await settle();
            const first = adapter.commands.length;
            expect(first).to.be.greaterThan(1);
            expect(adapter.commands.filter(c => c === 'get/day')).to.have.length(1);

            // afterwards it works again
            pressRefresh(adapter);
            await settle();
            expect(adapter.commands.filter(c => c === 'get/day')).to.have.length(2);
        });

        it('stops when the structure file was reloaded in the meantime', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(adapter);
            adapter.commands.length = 0;
            adapter.stateWrites.length = 0;

            let release!: () => void;
            const gate = new Promise<void>(resolve => (release = resolve));
            adapter.respond = async action => {
                await gate;
                return ok(defaultValue(action));
            };
            pressRefresh(adapter);
            await settle();
            expect(adapter.commands).to.deep.equal(['get/day']);

            adapter.generation++; // structure reloaded / adapter unloading
            release();
            await settle();

            expect(adapter.commands).to.deep.equal(['get/day']);
            expect(adapter.stateWrites).to.have.length(0);
        });

        it('lets the adapter own the polling interval', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(adapter);
            expect(adapter.intervals).to.have.length(1);

            adapter.commands.length = 0;
            adapter.intervals[0]();
            await settle();
            expect(adapter.commands).to.include('get/day');
        });
    });

    describe('Cpwr', () => {
        it('publishes one consistent value per update cycle', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(adapter);
            adapter.stateWrites.length = 0;

            await adapter.emit('u-ppwr', 5);
            await adapter.emit('u-gpwr', -1.5);
            await adapter.emit('u-spwr', 0.25);
            expect(adapter.stateWrites).to.not.include('efm.Cpwr'); // nothing yet, waiting for the rest
            expect(adapter.timeouts).to.have.length(1); // one write for the whole cycle, not one per event

            adapter.timeouts[0]();
            await settle();
            expect(adapter.states.get('efm.Cpwr')).to.equal(3.75);
            expect(adapter.stateWrites.filter(id => id === 'efm.Cpwr')).to.have.length(1);
        });

        it('waits for all three inputs and ignores invalid values', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(adapter);

            await adapter.emit('u-ppwr', 2);
            await adapter.emit('u-gpwr', 'garbage'); // parseFloat -> NaN
            adapter.timeouts.splice(0).forEach(t => t());
            await settle();
            expect(adapter.states.has('efm.Cpwr')).to.equal(false);

            await adapter.emit('u-gpwr', 1);
            await adapter.emit('u-spwr', 1);
            adapter.timeouts.splice(0).forEach(t => t());
            await settle();
            expect(adapter.states.get('efm.Cpwr')).to.equal(4);
        });

        it('is not calculated if the Miniserver provides it', async () => {
            const adapter = new FakeAdapter();
            const control = efmControl();
            control.states.Cpwr = 'u-cpwr';
            await loadEfm(adapter, control);

            await adapter.emit('u-ppwr', 2);
            expect(adapter.timeouts).to.have.length(0);
            expect(adapter.objects.get('efm.Cpwr').native.uuid).to.equal('u-cpwr');
        });
    });

    describe('structure file input', () => {
        it('survives nodes that are not a list', async () => {
            for (const nodes of [{ not: 'a list' }, null, 'text', 42]) {
                const adapter = new FakeAdapter();
                await loadEfm(adapter, efmControl({ nodes }));
                expect(adapter.commands.some(c => c.startsWith('getNodeValue/'))).to.equal(false);
                expect(adapter.states.get('efm.day.Import')).to.equal(1);
            }
        });

        it('drops nodes without a usable uuid, keeps the others', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(
                adapter,
                efmControl({
                    nodes: [
                        null,
                        { nodeType: 'Grid' },
                        { uuid: 'a;b', nodeType: 'Load' },
                        { uuid: 'has space', nodeType: 'Load' },
                        { uuid: 'good-1', nodeType: 'Load', nodes: 'broken' },
                    ],
                }),
            );

            const command = adapter.commands.find(c => c.startsWith('getNodeValue/day/'));
            expect(command).to.equal('getNodeValue/day/good-1');
            expect(adapter.objects.has('efm.nodes.good_1')).to.equal(true);
        });

        it('names the live state of a root node after the node (state UUID in actualEfmState)', async () => {
            const adapter = new FakeAdapter();
            await loadEfm(adapter);

            expect(adapter.objects.get('efm.actual0').common.name).to.equal('Energy: Grid');
            expect(adapter.objects.get('efm.actual0').common.role).to.equal('value.power');
        });
    });
});

describe('Meter (Config 13.1 states)', () => {
    function meterControl(details: Record<string, unknown>): Control {
        return {
            name: 'Meter',
            type: 'Meter',
            uuidAction: 'meter-action',
            room: '',
            cat: '',
            defaultRating: 0,
            isFavorite: false,
            isSecured: false,
            details,
            states: {
                actual: 'u-actual',
                total: 'u-total',
                totalNeg: 'u-neg',
                storage: 'u-storage',
                totalDay: 'u-day',
            },
        };
    }

    it('creates numeric states for the new values', async () => {
        const adapter = new FakeAdapter();
        await new Meter(adapter.asLoxone()).loadAsync('device', 'm', meterControl({ totalFormatNeg: '%.2f kWh' }));

        expect(adapter.objects.get('m.totalNeg').common.type).to.equal('number');
        expect(adapter.objects.get('m.storage').common.type).to.equal('number');
        expect(adapter.objects.get('m.totalDay').common.type).to.equal('number');

        await adapter.emit('u-neg', 1.5);
        expect(adapter.states.get('m.totalNeg')).to.equal(1.5);
        expect(adapter.states.get('m.totalNeg-formatted')).to.equal('1.50 kWh');
    });

    it('ignores a totalFormatNeg that is not a format string instead of failing on every event', async () => {
        for (const totalFormatNeg of [null, 5, {}]) {
            const adapter = new FakeAdapter();
            await new Meter(adapter.asLoxone()).loadAsync('device', 'm', meterControl({ totalFormatNeg }));
            expect(adapter.objects.has('m.totalNeg-formatted')).to.equal(false);
        }
    });
});

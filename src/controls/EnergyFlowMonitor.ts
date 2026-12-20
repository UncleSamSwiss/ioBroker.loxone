import type { Control } from '../structure-file';
import type { ControlType } from './control-base';
import { ControlBase } from './control-base';

/** A node of the Energy Flow Monitor, as described in the structure file (details.nodes). */
interface EfmNode {
    uuid: string;
    nodeType: string; // Grid | Storage | Production | Load | Wallbox | Group
    title?: string;
    icon?: string;
    actualEfmState?: string; // state name ("actual0") or the state's UUID (only root-level nodes)
    isRest?: boolean; // the root node's "Rest" (devices without own meter)
    ctrlUuid?: string; // the Meter control this node takes its values from
    nodes?: EfmNode[];
}

/** Power outputs of the block (see Loxone KB "Energieflussmonitor"). */
const POWER_STATES = [
    { name: 'Ppwr', role: 'value.power.produced', desc: 'Production power (>0 producing)' },
    { name: 'Gpwr', role: 'value.power', desc: 'Grid power (>0 import, <0 export)' },
    { name: 'Spwr', role: 'value.power', desc: 'Storage power (>0 discharging, <0 charging)' },
    { name: 'Cpwr', role: 'value.power.consumption', desc: 'Consumption power' },
    {
        name: 'Rest',
        role: 'value.power.consumption',
        desc: 'Remaining power of the top-level group (devices without own meter)',
    },
];

/** Further states reported by the Miniserver (seen on firmware in Dec 2026, not in the structure-file doc). */
const EXTRA_POWER_STATES = [
    { name: 'selfConsumption', role: 'value.power.consumption', desc: 'Self-consumed production power' },
    {
        name: 'storageChargeFromProduction',
        role: 'value.power',
        desc: 'Storage charging power coming from own production',
    },
];
const EXTRA_ENERGY_STATES = [
    { name: 'totalSelfConsumption', role: 'value.energy', desc: 'Self-consumed energy' },
    {
        name: 'totalStorageChargeFromProduction',
        role: 'value.energy',
        desc: 'Storage charge energy from own production',
    },
];

/** Energy-today outputs of the block. */
const ENERGY_TODAY_STATES = [
    { name: 'Ed', role: 'value.energy.produced', desc: 'Export today' },
    { name: 'Id', role: 'value.energy.consumed', desc: 'Import today' },
    { name: 'Pd', role: 'value.energy.produced', desc: 'Production today' },
    { name: 'Cd', role: 'value.energy.consumed', desc: 'Consumption today' },
    { name: 'Scd', role: 'value.energy', desc: 'Self consumption today' },
];

/** How often the period totals are fetched from the Miniserver. */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/** Maximum number of node UUIDs in one `getNodeValue` command (keeps the command string short). */
const NODE_CHUNK_SIZE = 20;

/**
 * Cpwr is published this long after the first of Ppwr/Gpwr/Spwr changed.
 * The three values of one update cycle arrive as separate events; waiting a moment makes them
 * produce one consistent Cpwr instead of one (partly outdated) value per event.
 */
const CPWR_COALESCE_MS = 100;

/** Period views supported by the EFM "get/{viewType}" command. */
const VIEW_TYPES = ['day', 'week', 'month', 'year', 'lifetime'] as const;
type ViewType = (typeof VIEW_TYPES)[number];

/** Values returned per node by `getNodeValue`. */
const NODE_VALUE_KEYS = ['total', 'totalNeg'] as const;

/** Result of a command sent to the Miniserver. */
interface CommandResult {
    /** false if the connection is unusable (the remaining requests of a refresh should be skipped). */
    connected: boolean;
    /** The response payload, if the Miniserver returned a usable one. */
    data?: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turns whatever a failed request rejected with into a readable message.
 * The socket rejects with the parsed Miniserver response (a plain object) or a numeric support
 * code, only rarely with an Error, so `${e}` would often just print "[object Object]".
 *
 * @param e The rejection value.
 */
function describeError(e: unknown): string {
    let text: string;
    if (e instanceof Error) {
        text = e.message;
    } else if (typeof e === 'string') {
        text = e;
    } else {
        try {
            text = JSON.stringify(e) ?? String(e);
        } catch {
            text = String(e);
        }
    }
    return text.length > 300 ? `${text.substring(0, 300)}...` : text;
}

/**
 * True if the Miniserver answered with an error code (e.g. unknown command), as opposed to
 * the connection itself being unusable (not connected, timeout, ...).
 *
 * @param e The rejection value of a request.
 */
function isMiniserverRejection(e: unknown): boolean {
    return isRecord(e) && 'LL' in e;
}

/**
 * Rounds away floating point noise of sums.
 *
 * @param value The value to round.
 */
function round(value: number): number {
    return Math.round(value * 1e6) / 1e6;
}

/**
 * Handler for the Energy Flow Monitor ("Energiefluss") control, available since Loxone Config 13.
 *
 * Live values (Ppwr, Gpwr, Spwr, prices, CO2, actual0..N for root nodes and, where the firmware
 * lists them, the block outputs Cpwr, Rest, Ed, Id, Pd, Cd, Scd, Co2d, Yd) are pushed by the
 * Miniserver as ordinary state updates. Period values for the whole monitor (`get/{viewType}`)
 * and for every node incl. those below a Verteiler (`getNodeValue/...`) are only available on
 * request, so they are polled periodically and can be refreshed via a button state.
 *
 * One instance is created per (re)load of the structure file. Everything that outlives the
 * load (the polling interval) is owned by the adapter and stopped when the structure is reloaded.
 */
export class EnergyFlowMonitor extends ControlBase {
    private controlName = '';
    private objectId = '';
    private actionUuid = '';
    private energyUnit = 'kWh';
    private allNodes: EfmNode[] = [];
    private storageNodes: EfmNode[] = [];

    /** The structure generation this instance was loaded for; if it changes, this instance is outdated. */
    private generation = 0;

    /** The refresh that is currently running (a second request while it runs just waits for it). */
    private refreshing?: Promise<void>;

    /** Commands that failed and haven't succeeded since (only the first failure is logged as a warning). */
    private readonly failedCommands = new Set<string>();

    /** Objects that were already created/updated by this instance (saves a database round trip per poll). */
    private readonly knownObjects = new Set<string>();

    /**
     * Loads the control and sets up state objects and event handlers.
     *
     * @param type The type of the control ('device' or 'channel').
     * @param uuid The unique identifier of the control.
     * @param control The control data from the structure file.
     */
    async loadAsync(type: ControlType, uuid: string, control: Control): Promise<void> {
        await this.updateObjectAsync(uuid, {
            type: type,
            common: {
                name: control.name,
                role: 'info',
            },
            native: { control },
        });

        this.controlName = control.name;
        this.objectId = uuid;
        this.actionUuid = control.uuidAction;
        this.generation = this.adapter.structureGeneration;

        const details = control.details || {};
        const powerUnit = this.unitFromFormat(details.actualFormat, 'kW');
        this.energyUnit = this.unitFromFormat(details.totalFormat, 'kWh');
        const nodes = this.sanitizeNodes(details.nodes);
        this.allNodes = this.flattenNodes(nodes);
        this.storageNodes = this.allNodes.filter(n => n.nodeType === 'Storage');

        // map "actualN" state names to the root node that uses them.
        // actualEfmState is documented as the state name, but real Miniservers put the state's UUID there.
        const nodesByEfmState = new Map<string, EfmNode>();
        const states = control.states || {};
        for (const node of nodes) {
            if (!node.actualEfmState) {
                continue;
            }
            const stateName =
                node.actualEfmState in states
                    ? node.actualEfmState
                    : Object.keys(states).find(key => states[key] === node.actualEfmState);
            if (stateName) {
                nodesByEfmState.set(stateName, node);
            }
        }

        const known = [
            ...POWER_STATES.map(s => s.name),
            ...ENERGY_TODAY_STATES.map(s => s.name),
            ...EXTRA_POWER_STATES.map(s => s.name),
            ...EXTRA_ENERGY_STATES.map(s => s.name),
            'Co2d',
            'Yd',
            'Pre',
            'Pri',
            'CO2',
            ...nodesByEfmState.keys(),
        ];
        // anything new Loxone adds later still shows up as text
        await this.loadOtherControlStatesAsync(control.name, uuid, control.states, known);

        // --- live power values (signs as defined by Loxone) ---
        // Only states that the Miniserver actually lists in control.states get created,
        // so block outputs missing from older firmware are simply skipped.
        for (const st of POWER_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: powerUnit,
                    desc: st.desc,
                },
            );
        }

        for (const st of EXTRA_POWER_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: powerUnit,
                    desc: st.desc,
                },
            );
        }
        for (const st of EXTRA_ENERGY_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: this.energyUnit,
                    desc: st.desc,
                },
            );
        }

        // --- Cpwr: computed live if the Miniserver doesn't push it ---
        await this.createComputedConsumptionAsync(uuid, control, powerUnit);

        // --- energy today (block outputs Ed, Id, Pd, Cd, Scd) ---
        for (const st of ENERGY_TODAY_STATES) {
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                st.name,
                'number',
                st.role,
                {
                    unit: this.energyUnit,
                    desc: st.desc,
                },
            );
        }
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Co2d', 'number', 'value', {
            unit: 'kg',
            desc: 'CO2 saved today (Pd x CO2)',
        });
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Yd', 'number', 'value', {
            desc: 'Yield today: (Pd - Ed) x Pri + Ed x Pre',
        });

        // --- tariffs / CO2 ---
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Pri', 'number', 'value', {
            desc: 'Import price per kWh (fixed parameter or from a spot price optimizer)',
        });
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'Pre', 'number', 'value', {
            desc: 'Export price per kWh (fixed parameter or from a spot price optimizer)',
        });
        await this.createSimpleControlStateObjectAsync(control.name, uuid, control.states, 'CO2', 'number', 'value', {
            unit: 'kg/kWh',
            desc: 'CO2 factor',
        });

        // --- root nodes with their own live state (actual0..N) ---
        for (const [stateName, node] of nodesByEfmState) {
            const label = node.title || node.nodeType;
            await this.createSimpleControlStateObjectAsync(
                control.name,
                uuid,
                control.states,
                stateName,
                'number',
                'value.power',
                {
                    name: `${control.name}: ${label}`,
                    unit: powerUnit,
                    desc: `Live value of node "${label}" (${node.nodeType})`,
                },
            );
        }

        // --- every node of the tree (meters, distributors/Verteiler, groups) ---
        await this.updateObjectAsync(`${uuid}.nodes`, {
            type: 'channel',
            common: { name: `${control.name}: nodes` },
            native: {},
        });
        for (const node of this.allNodes) {
            await this.updateObjectAsync(`${uuid}.nodes.${this.nodeId(node)}`, {
                type: 'channel',
                common: { name: `${control.name}: ${node.title || node.nodeType} (${node.nodeType})` },
                native: { node: { ...node, nodes: undefined } },
            });
        }

        // --- sub-controls: e.g. the "Rest" meter of the root node (a regular Meter control) ---
        await this.loadSubControlsAsync(uuid, control);

        // --- aggregated values, fetched on demand ---
        for (const view of VIEW_TYPES) {
            await this.updateObjectAsync(`${uuid}.${view}`, {
                type: 'channel',
                common: { name: `${control.name}: ${view}` },
                native: {},
            });
        }

        await this.createButtonCommandStateObjectAsync(control.name, uuid, 'refresh');
        this.addStateChangeListener(
            `${uuid}.refresh`,
            () => {
                void this.refresh();
            },
            { selfAck: true },
        );

        // Day/week/... totals (block outputs Ed, Id, Pd, Cd, Scd, Yd) are never pushed by the
        // Miniserver, so poll them. The adapter stops this interval when the structure is reloaded,
        // so a control that was removed in Loxone Config doesn't keep polling.
        this.adapter.setStructureInterval(() => void this.refresh(), REFRESH_INTERVAL_MS);
        void this.refresh();
    }

    /**
     * Fetches all period values. Never rejects (it runs unattended: from a timer, a state change
     * listener and at load time, none of which handle rejections).
     * If a refresh is already running, this just waits for it instead of starting a second one.
     *
     * @returns A promise that resolves when the refresh is done.
     */
    private refresh(): Promise<void> {
        if (!this.refreshing) {
            this.refreshing = this.refreshAllAsync()
                .catch(e => {
                    this.adapter.log.warn(`EFM ${this.controlName}: refresh failed: ${describeError(e)}`);
                })
                .finally(() => {
                    this.refreshing = undefined;
                });
        }
        return this.refreshing;
    }

    /**
     * Fetches the period values of the whole monitor and of all nodes.
     * Stops early if the connection is unusable, because the remaining requests would fail the same way.
     */
    private async refreshAllAsync(): Promise<void> {
        for (const view of VIEW_TYPES) {
            if (!(await this.fetchViewAsync(view))) {
                return;
            }
        }
        for (const view of VIEW_TYPES) {
            if (!(await this.fetchNodeValuesAsync(view))) {
                return;
            }
        }
    }

    /**
     * Requests one EFM view from the Miniserver and writes every returned number as a state,
     * e.g. `<uuid>.day.Import`, `<uuid>.month.Production`.
     *
     * The response contains the fields Export, Import, Production, Charge, Discharge, Consumption
     * and Income.
     *
     * @param view The view type ("day", "week", ...).
     * @returns false if the refresh should stop (connection unusable or this instance is outdated).
     */
    private async fetchViewAsync(view: ViewType): Promise<boolean> {
        if (this.isOutdated()) {
            return false;
        }
        const { connected, data } = await this.requestAsync(`get/${view}`);
        if (this.isOutdated()) {
            return false;
        }
        if (!data) {
            return connected;
        }

        for (const [key, value] of Object.entries(data)) {
            if (typeof value !== 'number' || !Number.isFinite(value)) {
                continue;
            }
            // Miniserver quirks (seen with Config 16/17, verified against the Loxone app):
            // - Charge/Discharge in the period views just repeat Export/Import; the real values come
            //   from the storage node(s) via getNodeValue (see fetchNodeValuesAsync).
            // - Income is only correct for "day"; all other periods return the same constant.
            if ((key === 'Charge' || key === 'Discharge') && this.storageNodes.length > 0) {
                continue;
            }
            if (key === 'Income' && view !== 'day') {
                continue;
            }
            const name = this.normalizeName(key);
            if (!name) {
                continue;
            }
            await this.writeNumberAsync(
                `${this.objectId}.${view}.${name}`,
                {
                    name: `${this.controlName}: ${view} ${key}`,
                    role: key === 'Income' ? 'value' : 'value.energy',
                    unit: key === 'Income' ? this.adapter.currency : this.energyUnit,
                },
                value,
            );
        }
        return true;
    }

    /**
     * Creates `<uuid>.Cpwr` = Ppwr + Gpwr + Spwr, updated when one of the three changes.
     * With Loxone's sign conventions (production >0, grid import >0, storage discharge >0) this
     * equals the Cpwr returned by `get/actual`. Skipped if the Miniserver pushes Cpwr itself.
     *
     * The three inputs arrive as separate events, so the sum is only published a moment after the
     * first of them changed; otherwise every update cycle would also write one or two values that
     * mix new and outdated inputs (and end up in history/logging adapters).
     *
     * @param uuid The unique identifier of the control.
     * @param control The control data from the structure file.
     * @param unit The power unit.
     */
    private async createComputedConsumptionAsync(uuid: string, control: Control, unit: string): Promise<void> {
        const parts = ['Ppwr', 'Gpwr', 'Spwr'];
        if (!control.states || 'Cpwr' in control.states) {
            return;
        }
        const missing = parts.filter(p => !(p in control.states));
        if (missing.length > 0) {
            this.adapter.log.debug(
                `EFM ${control.name}: Cpwr is not calculated, the Miniserver doesn't provide ${missing.join(', ')}`,
            );
            return;
        }
        const id = `${uuid}.Cpwr`;
        await this.updateStateObjectAsync(
            id,
            {
                name: `${control.name}: Cpwr`,
                read: true,
                write: false,
                type: 'number',
                role: 'value.power.consumption',
                unit,
                desc: 'Consumption power, calculated as Ppwr + Gpwr + Spwr',
            },
            control.states.Ppwr,
        );

        const current: Record<string, number | undefined> = {};
        let pending: ioBroker.Timeout | undefined;
        const publish = async (): Promise<void> => {
            pending = undefined;
            if (!parts.every(p => current[p] !== undefined)) {
                return;
            }
            const sum = parts.reduce((acc, p) => acc + (current[p] as number), 0);
            await this.setStateAck(id, Math.round(sum * 1000) / 1000);
        };

        for (const part of parts) {
            this.addStateEventHandler(
                control.states[part],
                value => {
                    const number = this.convertStateToFloat(value);
                    if (!Number.isFinite(number)) {
                        this.adapter.log.debug(`EFM ${control.name}: ignoring invalid ${part} value ${value}`);
                        return;
                    }
                    current[part] = number;
                    pending ??= this.adapter.setTimeout(() => {
                        publish().catch(e =>
                            this.adapter.log.warn(`EFM ${control.name}: couldn't update Cpwr: ${describeError(e)}`),
                        );
                    }, CPWR_COALESCE_MS);
                },
                `${uuid}-Cpwr-${part}`,
            );
        }
    }

    /**
     * Requests total/totalNeg of all nodes for one period via `getNodeValue/{viewType}/{uuid;uuid;...}`
     * and writes them to `<uuid>.nodes.<node>.<view>_total` / `<view>_totalNeg`.
     * Child nodes (below a Verteiler) have no live EFM state, so this is the only way to get them.
     *
     * The values of the storage node(s) are also the period's Discharge (total) and Charge (totalNeg),
     * summed up if there is more than one storage. They are only written if every storage reported
     * a value, otherwise the sum would be incomplete.
     *
     * @param view The view type ("day", "week", ...).
     * @returns false if the refresh should stop (connection unusable or this instance is outdated).
     */
    private async fetchNodeValuesAsync(view: ViewType): Promise<boolean> {
        const storageSums = {
            total: { sum: 0, count: 0 },
            totalNeg: { sum: 0, count: 0 },
        };

        for (let i = 0; i < this.allNodes.length; i += NODE_CHUNK_SIZE) {
            if (this.isOutdated()) {
                return false;
            }
            const chunk = this.allNodes.slice(i, i + NODE_CHUNK_SIZE);
            const { connected, data } = await this.requestAsync(
                `getNodeValue/${view}/${chunk.map(n => n.uuid).join(';')}`,
                `getNodeValue/${view}`,
            );
            if (this.isOutdated() || !connected) {
                return false;
            }
            if (!data) {
                continue;
            }

            for (const node of chunk) {
                const nodeValues = data[node.uuid];
                if (!isRecord(nodeValues)) {
                    continue;
                }
                for (const key of NODE_VALUE_KEYS) {
                    const value = nodeValues[key];
                    if (typeof value !== 'number' || !Number.isFinite(value)) {
                        continue;
                    }
                    await this.writeNumberAsync(
                        `${this.objectId}.nodes.${this.nodeId(node)}.${view}_${key}`,
                        {
                            name: `${node.title || node.nodeType}: ${view} ${key}`,
                            role: 'value.energy',
                            unit: this.energyUnit,
                        },
                        value,
                    );
                    if (node.nodeType === 'Storage') {
                        storageSums[key].sum += value;
                        storageSums[key].count++;
                    }
                }
            }
        }

        // storage: total = discharged, totalNeg = charged (Loxone sign convention)
        for (const key of NODE_VALUE_KEYS) {
            const { sum, count } = storageSums[key];
            if (this.storageNodes.length === 0 || count !== this.storageNodes.length) {
                continue;
            }
            const name = key === 'total' ? 'Discharge' : 'Charge';
            const titles = this.storageNodes.map(n => `"${n.title || n.nodeType}"`).join(', ');
            const source = this.storageNodes.length === 1 ? 'storage node' : 'storage nodes';
            await this.writeNumberAsync(
                `${this.objectId}.${view}.${name}`,
                {
                    name: `${this.controlName}: ${view} ${name}`,
                    role: 'value.energy',
                    unit: this.energyUnit,
                    desc: `Taken from ${source} ${titles}`,
                },
                round(sum),
            );
        }
        return true;
    }

    /**
     * Sends a command to the EFM and returns the unwrapped payload.
     * Failures are logged here (as a warning only the first time, so an unreachable Miniserver or
     * unsupported command doesn't fill the log every 5 minutes) and never thrown.
     *
     * @param command The command, e.g. "get/day".
     * @param label How to refer to the command in the log (defaults to the command).
     */
    private async requestAsync(command: string, label = command): Promise<CommandResult> {
        let raw: unknown;
        try {
            raw = await this.adapter.sendCommandAsync(this.actionUuid, command);
        } catch (e) {
            this.reportFailure(label, `failed: ${describeError(e)}`);
            // an error code of the Miniserver doesn't mean that the following commands fail as well
            return { connected: isMiniserverRejection(e) };
        }

        const data = this.parseResponse(raw);
        if (!data) {
            this.reportFailure(label, `returned an unexpected response: ${describeError(raw)}`);
            return { connected: true };
        }
        this.failedCommands.delete(label);
        return { connected: true, data };
    }

    /**
     * Logs a failed command: the first failure as warning, repeated ones only as debug.
     *
     * @param label The command as shown in the log.
     * @param message What went wrong.
     */
    private reportFailure(label: string, message: string): void {
        const text = `EFM ${this.controlName}: ${label} ${message}`;
        if (this.failedCommands.has(label)) {
            this.adapter.log.debug(text);
        } else {
            this.failedCommands.add(label);
            this.adapter.log.warn(text);
        }
    }

    /**
     * Creates the state object if this instance didn't do that yet, then sets the value.
     * The object is updated (not just created if missing) so changes of unit, role or currency
     * reach existing installations.
     *
     * @param id The local ID of the state.
     * @param common The common part of the state (type/read/write are filled in).
     * @param value The value to set.
     */
    private async writeNumberAsync(
        id: string,
        common: Pick<ioBroker.StateCommon, 'name' | 'role' | 'unit' | 'desc'>,
        value: number,
    ): Promise<void> {
        if (!this.knownObjects.has(id)) {
            await this.updateObjectAsync(id, {
                type: 'state',
                common: { ...common, type: 'number', read: true, write: false },
                native: {},
            });
            this.knownObjects.add(id);
        }
        await this.setStateAck(id, value);
    }

    /**
     * True if the structure file was reloaded (or the adapter is unloading) since this instance was
     * loaded; its data is then obsolete and it must not touch states or send commands anymore.
     */
    private isOutdated(): boolean {
        return this.generation !== this.adapter.structureGeneration;
    }

    /**
     * Validates the nodes from the structure file. Nodes without a usable UUID are dropped
     * (the UUID is used in object IDs and in the `getNodeValue` command, where ";" separates nodes).
     *
     * @param value The `details.nodes` (or `nodes` of a node) from the structure file.
     */
    private sanitizeNodes(value: unknown): EfmNode[] {
        if (!Array.isArray(value)) {
            return [];
        }
        const result: EfmNode[] = [];
        for (const item of value) {
            if (!isRecord(item) || typeof item.uuid !== 'string' || !/^[^\s;]+$/.test(item.uuid)) {
                this.adapter.log.debug(`EFM ${this.controlName}: ignoring invalid node ${describeError(item)}`);
                continue;
            }
            result.push({
                ...item,
                uuid: item.uuid,
                nodeType: typeof item.nodeType === 'string' ? item.nodeType : 'Unknown',
                title: typeof item.title === 'string' ? item.title : undefined,
                actualEfmState: typeof item.actualEfmState === 'string' ? item.actualEfmState : undefined,
                nodes: this.sanitizeNodes(item.nodes),
            });
        }
        return result;
    }

    /**
     * Returns all nodes of the tree, depth first.
     *
     * @param nodes The root nodes.
     */
    private flattenNodes(nodes: EfmNode[]): EfmNode[] {
        return nodes.flatMap(n => [n, ...this.flattenNodes(n.nodes ?? [])]);
    }

    /**
     * Stable object ID for a node: its uuid (titles can change and can collide).
     *
     * @param node The node.
     */
    private nodeId(node: EfmNode): string {
        return this.normalizeName(node.uuid);
    }

    /**
     * Unwraps the typical `{"LL":{"control":...,"value":...,"Code":"200"}}` response.
     *
     * @param raw The raw response.
     * @returns The payload if it is an object, otherwise undefined.
     */
    private parseResponse(raw: unknown): Record<string, unknown> | undefined {
        const parse = (text: string): unknown => {
            try {
                return JSON.parse(text);
            } catch {
                return undefined;
            }
        };

        const obj = typeof raw === 'string' ? parse(raw) : raw;
        const ll = isRecord(obj) ? obj.LL : undefined;
        let value: unknown = (isRecord(ll) ? ll.value : undefined) ?? ll ?? obj;
        if (typeof value === 'string') {
            value = parse(value);
        }
        return isRecord(value) ? value : undefined;
    }

    /**
     * Extracts the unit from a Loxone format string like "%.3f kW".
     *
     * @param format The format string from the structure file.
     * @param fallback The unit to use if none can be found.
     */
    private unitFromFormat(format: unknown, fallback: string): string {
        if (typeof format !== 'string') {
            return fallback;
        }
        const match = format.match(/%[-+ 0#]*\d*(?:\.\d+)?[a-zA-Z]\s*(.*)$/);
        return match?.[1]?.trim() || fallback;
    }
}

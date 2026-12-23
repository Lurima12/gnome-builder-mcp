// builder-mcp.js — GNOME Builder plugin exposing the internal D-Bus bridge.
// Loaded as an Ide.ApplicationAddin by libpeas (Loader=gjs).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Ide from 'gi://Ide';

const BUS_NAME = 'org.gnome.Builder.Mcp';
const OBJECT_PATH = '/org/gnome/Builder/Mcp';
const PLUGIN_VERSION = '0.0.1';
const PROTOCOL_VERSION = 1;

const NODE_XML = `
<node>
  <interface name="org.gnome.Builder.Mcp1">
    <method name="Call">
      <arg type="s" name="method" direction="in"/>
      <arg type="s" name="params_json" direction="in"/>
      <arg type="s" name="result_json" direction="out"/>
    </method>
    <signal name="Event">
      <arg type="s" name="event_json" direction="out"/>
    </signal>
  </interface>
</node>`;

function errorEnvelope(code, message) {
  return { ok: false, error: { code, message } };
}

function handleCall(method, params) {
  if (method === 'Ping') {
    return {
      ok: true,
      result: {
        pong: true,
        plugin_version: PLUGIN_VERSION,
        protocol: PROTOCOL_VERSION,
      },
    };
  }

  return errorEnvelope('unsupported', `Unknown bridge method: ${method}`);
}

export var BuilderMcpAddin = GObject.registerClass({
  Implements: [Ide.ApplicationAddin],
}, class BuilderMcpAddin extends GObject.Object {
  vfunc_load(app) {
    this._connection = null;
    this._registrationId = 0;
    this._busOwnerId = 0;
    this._nodeInfo = Gio.DBusNodeInfo.new_for_xml(NODE_XML);

    this._busOwnerId = Gio.bus_own_name(
      Gio.BusType.SESSION,
      BUS_NAME,
      Gio.BusNameOwnerFlags.NONE,
      (connection) => this._onBusAcquired(connection),
      () => log(`[builder-mcp] acquired ${BUS_NAME}`),
      () => log(`[builder-mcp] lost ${BUS_NAME}`)
    );

    log(`[builder-mcp] loaded plugin ${PLUGIN_VERSION}`);
  }

  vfunc_unload(app) {
    if (this._connection && this._registrationId) {
      this._connection.unregister_object(this._registrationId);
      this._registrationId = 0;
    }
    if (this._busOwnerId) {
      Gio.bus_unown_name(this._busOwnerId);
      this._busOwnerId = 0;
    }
    this._connection = null;
    log('[builder-mcp] unloaded plugin');
  }

  _onBusAcquired(connection) {
    this._connection = connection;
    try {
      this._registrationId = connection.register_object(
        OBJECT_PATH,
        this._nodeInfo.interfaces[0],
        (conn, sender, objectPath, interfaceName, methodName, parameters, invocation) => {
          this._onMethodCall(conn, methodName, parameters, invocation);
        },
        null,
        null
      );
      log(`[builder-mcp] exported ${OBJECT_PATH}`);
    } catch (e) {
      log(`[builder-mcp] failed to export object: ${e.message ?? e}`);
    }
  }

  _onMethodCall(connection, methodName, parameters, invocation) {
    if (methodName !== 'Call') {
      invocation.return_dbus_error(
        'org.gnome.Builder.Mcp1.UnknownMethod',
        `Unknown method: ${methodName}`
      );
      return;
    }

    let method = '';
    let paramsJson = '{}';
    try {
      [method, paramsJson] = parameters.deepUnpack();
    } catch (e) {
      invocation.return_value(new GLib.Variant('(s)', [
        JSON.stringify(errorEnvelope('invalid_params', `Invalid parameters: ${e.message ?? e}`)),
      ]));
      return;
    }

    let reply;
    try {
      const params = paramsJson ? JSON.parse(paramsJson) : {};
      const envelope = handleCall(method, params);
      reply = JSON.stringify(envelope);
    } catch (e) {
      reply = JSON.stringify(errorEnvelope('internal', String(e.message ?? e)));
    }

    invocation.return_value(new GLib.Variant('(s)', [reply]));
  }
});

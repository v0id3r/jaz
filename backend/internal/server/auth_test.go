package server

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"testing"

	"github.com/gluonfield/jaz/backend/internal/deviceauth"
	"github.com/gluonfield/jaz/backend/internal/mesh"
	"github.com/gluonfield/jaz/backend/internal/modelcatalog"
	"github.com/gluonfield/jaz/backend/internal/serverconfig"
	sqlitestore "github.com/gluonfield/jaz/backend/internal/storage/sqlite"
)

func TestAuthMiddlewareKeepsHealthPublic(t *testing.T) {
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "secret"}).Handler().ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/health", nil))
	if res.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
	var body struct {
		OK           bool `json:"ok"`
		AuthRequired bool `json:"auth_required"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if !body.OK || !body.AuthRequired {
		t.Fatalf("health = %#v", body)
	}
}

func TestAuthMiddlewareKeepsWellKnownDiscoveryPublic(t *testing.T) {
	for _, tc := range []struct {
		name     string
		authKey  string
		wantAuth string
	}{
		{"with auth key", "secret", "bearer"},
		{"without auth key", "", "none"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := httptest.NewRecorder()
			(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: tc.authKey}).Handler().ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/.well-known/jaz-server", nil))
			if res.Code != http.StatusOK {
				t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
			}
			var body serverDiscoveryResponse
			if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
				t.Fatal(err)
			}
			if !body.OK || body.Mode != "local" || body.Auth != tc.wantAuth || !body.Capabilities.SessionFileRead {
				t.Fatalf("discovery = %#v, want auth=%q", body, tc.wantAuth)
			}
		})
	}
}

func TestAuthMiddlewareRejectsMissingKey(t *testing.T) {
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "secret"}).Handler().ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/v1/auth/check", nil))
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

func TestAuthMiddlewareRejectsQueryKeyForSessionFileJSON(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/sessions/session-id/file?path=paper.pdf&key=secret", nil)
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "secret"}).withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(res, req)
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

func TestAuthMiddlewareRejectsQueryKeyOnMutations(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/v1/onboarding?key=secret", nil)
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "secret"}).withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(res, req)
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

func TestAuthMiddlewareRejectsWebsiteOriginBrowserExtensionWithoutKey(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/sessions/thread/browser", nil)
	req.RemoteAddr = "127.0.0.1:53124"
	req.Header.Set("Origin", "https://example.com")
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key"}).withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(res, req)
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

func TestAuthMiddlewareRejectsMalformedChromeExtensionOriginWithoutKey(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/sessions/thread/browser", nil)
	req.RemoteAddr = "127.0.0.1:53124"
	req.Header.Set("Origin", "chrome-extension://abcdefghijklmnop")
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key"}).withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(res, req)
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

func TestAuthMiddlewareRejectsRemoteBrowserExtensionWithoutKey(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/sessions/thread/browser", nil)
	req.RemoteAddr = "203.0.113.10:53124"
	req.Header.Set("Origin", "chrome-extension://abcdefghijklmnopabcdefghijklmnop")
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key"}).withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(res, req)
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

// The project panel opens its overview stream with a resource ticket, the
// way EventSource authenticates; other project routes still need the key.
func TestAuthMiddlewareAcceptsResourceTicketOnProjectOverviewStream(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	srv := &Server{AuthKey: "secret", Routes: Routes{
		{Pattern: "GET /v1/spaces/{id}/overview/events", Handler: ok},
		{Pattern: "GET /v1/spaces/{id}/overview", Handler: ok},
	}}
	_, ticket := deviceResourceTicket(t, srv)
	handler := srv.Handler()
	for path, want := range map[string]int{
		"/v1/spaces/prj_1/overview/events?ticket=" + ticket:   http.StatusOK,
		"/v1/spaces/prj_1/overview?ticket=" + ticket:          http.StatusUnauthorized,
		"/v1/spaces/prj_1/overview/events?ticket=tk_forged.x": http.StatusUnauthorized,
	} {
		res := httptest.NewRecorder()
		handler.ServeHTTP(res, httptest.NewRequest(http.MethodGet, path, nil))
		if res.Code != want {
			t.Fatalf("GET %s = %d, want %d", path, res.Code, want)
		}
	}
}

func TestSwarmResourceTicketsAuthorizeOnlyScreenshotGETs(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusOK) })
	srv := &Server{AuthKey: "secret", Routes: Routes{
		{Pattern: "GET /v1/threads/{id}/swarm", Handler: ok},
		{Pattern: "GET /v1/threads/{id}/swarm/screenshots/{seq}/{index}", Handler: ok},
	}}
	_, ticket := deviceResourceTicket(t, srv)
	handler := srv.Handler()
	overview := "/v1/threads/thread_1/swarm"
	screenshot := overview + "/screenshots/12/0"
	cases := []struct {
		name, method, path, ticket, bearer string
		status                             int
	}{
		{"valid screenshot ticket", "GET", screenshot, ticket, "", http.StatusOK},
		{"tampered screenshot ticket", "GET", screenshot, ticket + "x", "", http.StatusUnauthorized},
		{"valid overview ticket", "GET", overview, ticket, "", http.StatusUnauthorized},
		{"tampered overview ticket", "GET", overview, ticket + "x", "", http.StatusUnauthorized},
		{"missing thread", "GET", "/v1/threads//swarm/screenshots/12/0", ticket, "", http.StatusUnauthorized},
		{"negative sequence", "GET", overview + "/screenshots/-1/0", ticket, "", http.StatusUnauthorized},
		{"nonnumeric index", "GET", overview + "/screenshots/12/a", ticket, "", http.StatusUnauthorized},
		{"extra path", "GET", screenshot + "/extra", ticket, "", http.StatusUnauthorized},
		{"other method", "HEAD", screenshot, ticket, "", http.StatusUnauthorized},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(tc.method, tc.path+"?ticket="+tc.ticket, nil)
			if tc.bearer != "" {
				req.Header.Set("Authorization", "Bearer "+tc.bearer)
			}
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, req)
			if res.Code != tc.status {
				t.Fatalf("status = %d, want %d", res.Code, tc.status)
			}
		})
	}
}

func TestAuthMiddlewareAdmitsAgentNetworksOnlyToInternalMCP(t *testing.T) {
	store, err := sqlitestore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	devices := deviceauth.New(store)
	if _, err := devices.Register(testDeviceInfo("First Mac", "desktop", 1)); err != nil {
		t.Fatal(err)
	}
	server := &Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key", Devices: devices, ServerConfig: serverconfig.Config{
		AgentNetworks: []netip.Prefix{netip.MustParsePrefix("10.216.94.0/24")},
	}}
	for _, tc := range []struct {
		path, remote, key, forwarded string
		want                         int
	}{
		{serverconfig.MCPProxyPath, "10.216.94.70:40000", "root-key", "", http.StatusNoContent},
		{serverconfig.JazToolsMCPPath, "10.216.94.70:40000", "root-key", "", http.StatusNoContent},
		{serverconfig.JazToolsMCPPath, "10.216.94.70:40000", "", "", http.StatusUnauthorized},
		{serverconfig.JazToolsMCPPath, "10.216.94.70:40000", "root-key", "203.0.113.7", http.StatusForbidden},
		{serverconfig.MCPProxyPath, "10.216.93.11:40000", "root-key", "", http.StatusForbidden},
		{"/v1/sessions", "10.216.94.70:40000", "root-key", "", http.StatusForbidden},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.path, nil)
		req.RemoteAddr = tc.remote
		if tc.key != "" {
			req.Header.Set("Authorization", "Bearer "+tc.key)
		}
		if tc.forwarded != "" {
			req.Header.Set("X-Forwarded-For", tc.forwarded)
		}
		res := httptest.NewRecorder()
		server.withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		})).ServeHTTP(res, req)
		if res.Code != tc.want {
			t.Fatalf("%s from %s: status = %d, want %d", tc.path, tc.remote, res.Code, tc.want)
		}
	}
}

func TestAuthMiddlewareAdmitsMeshNetworksOnlyThroughTunnels(t *testing.T) {
	store, err := sqlitestore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	devices := deviceauth.New(store)
	if _, err := devices.Register(testDeviceInfo("First Mac", "desktop", 1)); err != nil {
		t.Fatal(err)
	}
	server := &Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key", Devices: devices, ServerConfig: serverconfig.Config{
		AgentNetworks: []netip.Prefix{netip.MustParsePrefix("10.216.94.0/24"), netip.MustParsePrefix("10.216.92.10/32")},
		MeshNetworks:  []netip.Prefix{netip.MustParsePrefix("10.216.94.0/24")},
	}}
	for _, tc := range []struct {
		path, remote, key, session string
		want                       int
	}{
		{serverconfig.JazToolsMCPPath, "10.216.94.70:40000", "", "s1", http.StatusNoContent},
		{serverconfig.MCPProxyPath, "10.216.94.70:40000", "root-key", "s1", http.StatusNoContent},
		{"/v1/sessions", "10.216.94.70:40000", "root-key", "s1", http.StatusForbidden},
		{serverconfig.JazToolsMCPPath, "10.216.94.70:40000", "root-key", "", http.StatusForbidden},
		{serverconfig.JazToolsMCPPath, "10.216.94.70:40000", "", "", http.StatusUnauthorized},
		{serverconfig.JazToolsMCPPath, "10.216.92.10:40000", "root-key", "", http.StatusNoContent},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.path, nil)
		req.RemoteAddr = tc.remote
		if tc.key != "" {
			req.Header.Set("Authorization", "Bearer "+tc.key)
		}
		if tc.session != "" {
			req = req.WithContext(mesh.WithSession(req.Context(), tc.session))
		}
		res := httptest.NewRecorder()
		server.withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		})).ServeHTTP(res, req)
		if res.Code != tc.want {
			t.Fatalf("%s from %s (key %t, session %q): status = %d, want %d", tc.path, tc.remote, tc.key != "", tc.session, res.Code, tc.want)
		}
	}
}

// deviceResourceTicket gives srv a device service and a ticket of one of its devices.
// deviceResourceTicket registers a device on srv and returns its bearer token
// and a resource ticket issued to it.
func deviceResourceTicket(t *testing.T, srv *Server) (string, string) {
	t.Helper()
	store, err := sqlitestore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	srv.Devices = deviceauth.New(store)
	registered, err := srv.Devices.Register(testDeviceInfo("Browser", "browser", 1))
	if err != nil {
		t.Fatal(err)
	}
	ticket, err := srv.Devices.IssueResourceTicket(registered.Token)
	if err != nil {
		t.Fatal(err)
	}
	return registered.Token, ticket.Token
}

func TestAuthMiddlewareAcceptsBearerKey(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/v1/auth/check", nil)
	req.Header.Set("Authorization", "Bearer secret")
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "secret"}).Handler().ServeHTTP(res, req)
	if res.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

func TestAuthMiddlewareRejectsLocalBrowserExtensionWithoutKeyAfterBootstrap(t *testing.T) {
	store, err := sqlitestore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	devices := deviceauth.New(store)
	if _, err := devices.Register(testDeviceInfo("First Mac", "desktop", 1)); err != nil {
		t.Fatal(err)
	}

	req := httptest.NewRequest(http.MethodGet, "/v1/sessions/thread/browser", nil)
	req.RemoteAddr = "127.0.0.1:53124"
	req.Header.Set("Origin", "chrome-extension://abcdefghijklmnopabcdefghijklmnop")
	res := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key", Devices: devices}).withAuth(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})).ServeHTTP(res, req)
	if res.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, body = %s", res.Code, res.Body.String())
	}
}

func TestAuthMiddlewareRequiresDeviceAfterBootstrap(t *testing.T) {
	store, err := sqlitestore.New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	devices := deviceauth.New(store)
	registered, err := devices.Register(testDeviceInfo("First Mac", "desktop", 1))
	if err != nil {
		t.Fatal(err)
	}

	rootReq := httptest.NewRequest(http.MethodGet, "/v1/auth/check", nil)
	rootReq.Header.Set("Authorization", "Bearer root-key")
	rootRes := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key", Devices: devices}).Handler().ServeHTTP(rootRes, rootReq)
	if rootRes.Code != http.StatusForbidden {
		t.Fatalf("root status = %d, body = %s", rootRes.Code, rootRes.Body.String())
	}

	deviceReq := httptest.NewRequest(http.MethodGet, "/v1/auth/check", nil)
	deviceReq.Header.Set("Authorization", "Bearer "+registered.Token)
	deviceRes := httptest.NewRecorder()
	(&Server{ModelCatalog: modelcatalog.NewService(nil), AuthKey: "root-key", Devices: devices}).Handler().ServeHTTP(deviceRes, deviceReq)
	if deviceRes.Code != http.StatusOK {
		t.Fatalf("device status = %d, body = %s", deviceRes.Code, deviceRes.Body.String())
	}
}

func testDeviceInfo(name, kind string, seed byte) deviceauth.Registration {
	raw := make([]byte, 32)
	for i := range raw {
		raw[i] = seed
	}
	sum := sha256.Sum256(raw)
	return deviceauth.Registration{
		Identity: deviceauth.DeviceIdentity{
			DeviceID:  hex.EncodeToString(sum[:]),
			PublicKey: base64.RawURLEncoding.EncodeToString(raw),
		},
		Profile: deviceauth.DeviceProfile{
			Name: name,
			Kind: kind,
		},
	}
}

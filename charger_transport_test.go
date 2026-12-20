package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func withTestHTTPClient(t *testing.T, client *http.Client) {
	t.Helper()
	old := httpClient
	httpClient = client
	t.Cleanup(func() { httpClient = old })
}

func TestReadHTTPChargerStatus(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/status" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		_, _ = fmt.Fprint(w, `{"lmo":4,"amp":12,"psm":1,"nrg":[0,0,0,0,0,0,0,0,0,0,0,2760],"eto":12345.6}`)
	}))
	defer server.Close()
	withTestHTTPClient(t, server.Client())

	status, err := readHTTPChargerStatus(Config{ChargerIP: server.Listener.Addr().String()})
	if err != nil {
		t.Fatalf("readHTTPChargerStatus: %v", err)
	}
	if status.Lmo == nil || *status.Lmo != 4 || status.Amp == nil || *status.Amp != 12 || status.Psm == nil || *status.Psm != 1 {
		t.Fatalf("unexpected status fields: %+v", status)
	}
	if status.PowerW != 2760 || status.EnergyWh != 12345.6 {
		t.Fatalf("power/energy = %dW / %.1fWh, want 2760W / 12345.6Wh", status.PowerW, status.EnergyWh)
	}
}

func TestReadHTTPChargerStatusRejectsHTTPError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
	}))
	defer server.Close()
	withTestHTTPClient(t, server.Client())

	if _, err := readHTTPChargerStatus(Config{ChargerIP: server.Listener.Addr().String()}); err == nil {
		t.Fatal("expected non-200 HTTP response to fail")
	}
}

func TestHTTPChargerAmperageWrite(t *testing.T) {
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.RequestURI()
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()
	withTestHTTPClient(t, server.Client())

	if err := setChargerAmperage(Config{ChargerIP: server.Listener.Addr().String(), ChargerTransport: "http"}, 10); err != nil {
		t.Fatalf("setChargerAmperage: %v", err)
	}
	if gotPath != "/api/set?amp=10" {
		t.Fatalf("request path = %q, want /api/set?amp=10", gotPath)
	}
}

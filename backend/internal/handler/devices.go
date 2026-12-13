package handler

import (
	"context"
	"errors"
	"net/http"

	"github.com/google/uuid"

	"github.com/homeganizr/homeganizr/backend/internal/api/gen"
	"github.com/homeganizr/homeganizr/backend/internal/i18n"
	"github.com/homeganizr/homeganizr/backend/internal/service"
)

const (
	codeDeviceNotFound = "device_not_found"
	codeCurrentDevice  = "current_device"
)

// Devices is what the handler needs from the device service.
type Devices interface {
	List(ctx context.Context) ([]service.DeviceView, error)
	Remove(ctx context.Context, deviceID uuid.UUID) error
	// SignOutOthers ends every other device of the signed-in member and
	// replaces this device's session.
	SignOutOthers(ctx context.Context) (service.SignedOutOthers, error)
}

// WithDevices gives the handler the device service. It returns h.
func (h *Handler) WithDevices(devices Devices) *Handler {
	h.devices = devices
	return h
}

func (h *Handler) ListDevices(ctx context.Context, _ gen.ListDevicesRequestObject) (gen.ListDevicesResponseObject, error) {
	views, err := h.devices.List(ctx)
	if err != nil {
		return nil, err
	}
	out := make(gen.Devices, len(views))
	for i, v := range views {
		out[i] = gen.Device{
			Id: v.ID, Browser: gen.BrowserFamily(v.Browser), System: gen.SystemFamily(v.System),
			Current: v.Current, SignedIn: v.SignedIn, LastUsedAt: v.LastUsedAt,
		}
	}
	return gen.ListDevices200JSONResponse(out), nil
}

func (h *Handler) RemoveDevice(ctx context.Context, req gen.RemoveDeviceRequestObject) (gen.RemoveDeviceResponseObject, error) {
	err := h.devices.Remove(ctx, req.DeviceId)
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		return gen.RemoveDevice204Response{}, nil
	case errors.Is(err, service.ErrDeviceNotFound):
		return gen.RemoveDevice404JSONResponse(refuse(ctx, refusal{status: http.StatusNotFound, code: codeDeviceNotFound, id: i18n.ErrorDeviceNotFound})), nil
	case errors.Is(err, service.ErrCurrentDevice):
		return gen.RemoveDevice409JSONResponse(refuse(ctx, refusal{status: http.StatusConflict, code: codeCurrentDevice, id: i18n.ErrorCurrentDevice})), nil
	case errors.As(err, &tooMany):
		return gen.RemoveDevice429JSONResponse{TooManyRequestsJSONResponse: tooManyRooms(ctx, tooMany)}, nil
	}
	return nil, err
}

// SignOutOtherDevices signs the member out of every other device and gives
// this one a new session and a new marker: the answer sets the session
// cookie, and the devices cookie the pipeline writes.
func (h *Handler) SignOutOtherDevices(ctx context.Context, _ gen.SignOutOtherDevicesRequestObject) (gen.SignOutOtherDevicesResponseObject, error) {
	out, err := h.devices.SignOutOthers(ctx)
	var tooMany *service.TooManyError
	switch {
	case err == nil:
		cookie := h.cookies.IssueFor(out.Token, out.Remaining)
		return gen.SignOutOtherDevices204Response{Headers: gen.SignOutOtherDevices204ResponseHeaders{SetCookie: &cookie}}, nil
	case errors.As(err, &tooMany):
		return gen.SignOutOtherDevices429JSONResponse{TooManyRequestsJSONResponse: tooManyRooms(ctx, tooMany)}, nil
	}
	return nil, err
}

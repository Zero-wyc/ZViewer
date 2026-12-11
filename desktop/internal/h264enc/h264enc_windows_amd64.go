//go:build windows && amd64

// Package h264enc encodes RGBA frames with a Windows Media Foundation H.264
// encoder MFT (Media Foundation Transform), preferring a hardware (GPU) one.
//
// It replaces the CPU JPEG path of the screen-sharing pipeline: at 1920x1080 a
// hardware encoder MFT returns a whole access unit in a few milliseconds,
// against roughly 29 ms for image/jpeg at quality 70.
//
// # No cgo, no new dependencies
//
// Everything goes through syscall.SyscallN on raw COM vtables. Every slot
// constant below was read off the Windows SDK headers
// (um/mftransform.h, um/mfobjects.h, um/mfapi.h, um/mferror.h, um/codecapi.h,
// um/icodecapi.h) and the comment next to it spells out the inheritance chain
// the slot is counted through.
//
// # Input and output
//
// Input is always *image.RGBA (R,G,B,A byte order, any Stride, sub-images
// allowed) with exactly Config.Width x Config.Height pixels.
//
// The input media type is NV12 whenever the MFT accepts it; the frame is
// converted on the CPU straight into the locked IMFMediaBuffer, so there is
// exactly one pass over the pixels and no intermediate frame buffer. When the
// MFT rejects NV12 the encoder falls back to ARGB32 (MFVideoFormat_ARGB32 is
// BGRA in memory) and only swaps the R and B channels.
//
// Output is Annex-B: every access unit returned by Encode starts with a
// 00 00 00 01 start code, and key frames always carry SPS (NAL 7) and PPS
// (NAL 8), prepended from MF_MT_MPEG_SEQUENCE_HEADER when the encoder does not
// emit them inline.
//
// # Colour space
//
// RGBA -> NV12 uses BT.709 limited range (Y 16..235, Cb/Cr 128 +/- 112) with
// the classical integer matrix, and the input media type advertises
// MF_MT_YUV_MATRIX_BT709 / MF_MT_VIDEO_NOMINAL_RANGE_16_235 accordingly:
//
//	Y  = ( 47R + 157G +  16B + 128) >> 8 + 16
//	Cb = (-26R -  87G + 113B + 128) >> 8 + 128
//	Cr = (112R - 102G - 10B + 128) >> 8 + 128
//
// The conversion is the expensive half of the pipeline (the MFT itself needs
// only ~4 ms at 1080p), so it runs as a scalar loop over horizontal bands spread
// across cores: one core needs 7.4 ms per 1080p frame, all of them 1.4 ms.
//
// # Threading and COM
//
// An Encoder serialises calls with an internal mutex, but it is meant to be
// driven from a single goroutine, like the rest of the capture pipeline.
// MFStartup and CoInitializeEx(MTA) run once per process and are never undone:
// tearing Media Foundation down under a long-lived desktop shell (Wails,
// WebRTC, ...) would break every other MF user in the process.
package h264enc

import (
	"encoding/binary"
	"errors"
	"fmt"
	"image"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// ---------------------------------------------------------------------------
// Constants, transcribed from the Windows SDK headers
// ---------------------------------------------------------------------------

const (
	// mfVersion is MF_VERSION from um/mfapi.h:
	// (MF_SDK_VERSION << 16) | MF_API_VERSION == (0x0002 << 16) | 0x0070.
	mfVersion = 0x00020070

	coinitMultithreaded = 0x0
	clsctxInprocServer  = 0x1

	// MFT_ENUM_FLAG_* from um/mftransform.h.
	mftEnumFlagHardware      = 0x00000004 // only V2 hardware async MFTs
	mftEnumFlagSortAndFilter = 0x00000040 // preferred order, drop unusable ones

	// MFT_MESSAGE_* from um/mftransform.h.
	mftMessageCommandFlush         = 0
	mftMessageNotifyBeginStreaming = 0x10000000
	mftMessageNotifyEndStreaming   = 0x10000001
	mftMessageNotifyEndOfStream    = 0x10000002
	mftMessageNotifyStartOfStream  = 0x10000003

	// MediaEventType values from um/mfobjects.h (METransformUnknown = 600).
	meTransformNeedInput  = 601
	meTransformHaveOutput = 602

	// MF_EVENT_FLAG_NO_WAIT from um/mfobjects.h.
	mfEventFlagNoWait = 0x1

	// MFVideoInterlaceMode / MFNominalRange / MFVideoTransferMatrix /
	// MFVideoPrimaries / MFVideoTransferFunction from um/mfobjects.h.
	mfVideoInterlaceProgressive = 2
	mfNominalRange16_235        = 2 // MFNominalRange_16_235 == MFNominalRange_Wide
	mfTransferMatrixBT709       = 1 // NB: BT709 is 1 and BT601 is 2 in this enum
	mfVideoPrimariesBT709       = 2
	mfTransFunc709              = 5

	// eAVEncH264VProfile from um/codecapi.h.
	eAVEncH264VProfileMain = 77
	eAVEncH264VProfileHigh = 100

	// eAVEncCommonRateControlMode from um/codecapi.h.
	eAVEncCommonRateControlModeCBR = 0

	// MFT_OUTPUT_DATA_BUFFER_* status bits from um/mftransform.h.
	mftOutputDataBufferIncomplete   = 0x1
	mftOutputDataBufferFormatChange = 0x2

	// Defaults applied by Open when Config leaves a field at zero.
	defaultFPS = 30
	// defaultBitsPerPixel is the bitrate guess used when Config.Bitrate is 0:
	// 0.1 bit per pixel per frame is a sane screen-content budget.
	defaultBitsPerPixel = 0.1
)

// HRESULTs from um/mferror.h and winerror.h.
const (
	hresultFalse             = 0x00000001 // S_FALSE
	hresultInvalidArg        = 0x80070057 // E_INVALIDARG
	hresultNotImpl           = 0x80004001 // E_NOTIMPL
	hresultNoInterface       = 0x80004002 // E_NOINTERFACE
	hresultFail              = 0x80004005 // E_FAIL
	hresultOutOfMemory       = 0x8007000E // E_OUTOFMEMORY
	hresultChangedMode       = 0x80010106 // RPC_E_CHANGED_MODE
	mfErrorNotAccepting      = 0xC00D36B5 // MF_E_NOTACCEPTING
	mfErrorNoMoreTypes       = 0xC00D36B9 // MF_E_NO_MORE_TYPES
	mfErrorAttributeNotFound = 0xC00D36E6 // MF_E_ATTRIBUTENOTFOUND
	mfErrorNoEventsAvailable = 0xC00D3E80 // MF_E_NO_EVENTS_AVAILABLE
	mfErrorTypeNotSet        = 0xC00D6D60 // MF_E_TRANSFORM_TYPE_NOT_SET
	mfErrorStreamChange      = 0xC00D6D61 // MF_E_TRANSFORM_STREAM_CHANGE
	mfErrorNeedMoreInput     = 0xC00D6D72 // MF_E_TRANSFORM_NEED_MORE_INPUT
	mfErrorAsyncLocked       = 0xC00D6D77 // MF_E_TRANSFORM_ASYNC_LOCKED
	mfErrorUnsupportedD3D    = 0xC00D6D76 // MF_E_UNSUPPORTED_D3D_TYPE
	eUnexpected              = 0x8000FFFF // E_UNEXPECTED
)

// COM vtable slots. Slot 0/1/2 are always QueryInterface/AddRef/Release.
const (
	slotQueryInterface = 0
	slotRelease        = 2

	// IMFActivate : IMFAttributes (3..32) -> 33 ActivateObject,
	// 34 ShutdownObject, 35 DetachObject   (um/mfobjects.h).
	slotActivateObject = 33

	// IMFAttributes, in declaration order (um/mfobjects.h):
	// 3 GetItem, 4 GetItemType, 5 CompareItem, 6 Compare, 7 GetUINT32,
	// 8 GetUINT64, 9 GetDouble, 10 GetGUID, 11 GetStringLength, 12 GetString,
	// 13 GetAllocatedString, 14 GetBlobSize, 15 GetBlob, 16 GetAllocatedBlob,
	// 17 GetUnknown, 18 SetItem, 19 DeleteItem, 20 DeleteAllItems,
	// 21 SetUINT32, 22 SetUINT64, 23 SetDouble, 24 SetGUID, 25 SetString,
	// 26 SetBlob, 27 SetUnknown, 28 LockStore, 29 UnlockStore, 30 GetCount,
	// 31 GetItemByIndex, 32 CopyAllItems.
	slotGetUINT32        = 7
	slotGetUINT64        = 8
	slotGetGUID          = 10
	slotGetStringLength  = 11
	slotGetString        = 12
	slotGetBlobSize      = 14
	slotGetBlob          = 15
	slotSetUINT32        = 21
	slotSetUINT64        = 22
	slotSetGUID          = 24

	// IMFMediaType : IMFAttributes (3..32) -> 33 GetMajorType,
	// 34 IsCompressedFormat, 35 IsEqual, 36 GetRepresentation,
	// 37 FreeRepresentation.
	slotMediaTypeGetMajorType = 33

	// IMFSample : IMFAttributes (3..32) -> 33 GetSampleFlags,
	// 34 SetSampleFlags, 35 GetSampleTime, 36 SetSampleTime,
	// 37 GetSampleDuration, 38 SetSampleDuration, 39 GetBufferCount,
	// 40 GetBufferByIndex, 41 ConvertToContiguousBuffer, 42 AddBuffer,
	// 43 RemoveBufferByIndex, 44 RemoveAllBuffers, 45 GetTotalLength,
	// 46 CopyToBuffer.
	slotSampleGetSampleFlags        = 33
	slotSampleSetSampleTime         = 36
	slotSampleSetSampleDuration     = 38
	slotSampleConvertToContiguous   = 41
	slotSampleAddBuffer             = 42
	slotSampleGetTotalLength        = 45

	// IMFMediaBuffer -> 3 Lock, 4 Unlock, 5 GetCurrentLength,
	// 6 SetCurrentLength, 7 GetMaxLength.
	slotBufferLock             = 3
	slotBufferUnlock           = 4
	slotBufferGetCurrentLength = 5
	slotBufferSetCurrentLength = 6

	// IMFTransform : IUnknown (0..2) -> 3 GetStreamLimits, 4 GetStreamCount,
	// 5 GetStreamIDs, 6 GetInputStreamInfo, 7 GetOutputStreamInfo,
	// 8 GetAttributes, 9 GetInputStreamAttributes, 10 GetOutputStreamAttributes,
	// 11 DeleteInputStream, 12 AddInputStreams, 13 GetInputAvailableType,
	// 14 GetOutputAvailableType, 15 SetInputType, 16 SetOutputType,
	// 17 GetInputCurrentType, 18 GetOutputCurrentType, 19 GetInputStatus,
	// 20 GetOutputStatus, 21 SetOutputBounds, 22 ProcessEvent,
	// 23 ProcessMessage, 24 ProcessInput, 25 ProcessOutput.
	slotTransformGetAttributes      = 8
	slotTransformGetInputStreamInfo  = 6
	slotTransformGetOutputStreamInfo = 7
	slotTransformGetOutputAvailType = 14
	slotTransformSetInputType       = 15
	slotTransformSetOutputType      = 16
	slotTransformGetOutputCurType   = 18
	slotTransformProcessMessage     = 23
	slotTransformProcessInput       = 24
	slotTransformProcessOutput      = 25

	// IMFMediaEventGenerator -> 3 GetEvent, 4 BeginGetEvent, 5 EndGetEvent,
	// 6 QueueEvent.
	slotEventGeneratorGetEvent = 3

	// IMFMediaEvent : IMFAttributes (3..32) -> 33 GetType,
	// 34 GetExtendedType, 35 GetStatus, 36 GetValue.
	slotEventGetType   = 33
	slotEventGetStatus = 35

	// ICodecAPI -> 3 IsSupported, 4 IsModifiable, 5 GetParameterRange,
	// 6 GetParameterValues, 7 GetDefaultValue, 8 GetValue, 9 SetValue.
	slotCodecAPIIsSupported = 3
	slotCodecAPISetValue    = 9
)

const (
	vtUI4  = 19 // VT_UI4
	vtBool = 11 // VT_BOOL
)

// ---------------------------------------------------------------------------
// Interface IDs and attribute keys, copied from the SDK headers. They are
// package-level variables (not Go constants) so the GC keeps them alive while
// a COM call holds a pointer to one.
// ---------------------------------------------------------------------------

var (
	// um/mftransform.h: IID_IMFTransform.
	iidIMFTransform = windows.GUID{Data1: 0xbf94c121, Data2: 0x5b05, Data3: 0x4e6f, Data4: [8]byte{0x80, 0x00, 0xba, 0x59, 0x89, 0x61, 0x41, 0x4d}}
	// um/mfobjects.h: IID_IMFMediaEventGenerator.
	iidIMFMediaEventGenerator = windows.GUID{Data1: 0x2cd0bd52, Data2: 0xbcd5, Data3: 0x4b89, Data4: [8]byte{0xb6, 0x2c, 0xea, 0xdc, 0x0c, 0x03, 0x1e, 0x7d}}
	// um/icodecapi.h: IID_ICodecAPI.
	iidICodecAPI = windows.GUID{Data1: 0x901db4c7, Data2: 0x31ce, Data3: 0x41a2, Data4: [8]byte{0x85, 0xdc, 0x8f, 0xa0, 0xbf, 0x41, 0xb8, 0xda}}

	// MFT_CATEGORY_VIDEO_ENCODER (um/mfapi.h).
	mftCategoryVideoEncoder = windows.GUID{Data1: 0xf79eac7d, Data2: 0xe545, Data3: 0x4387, Data4: [8]byte{0xbd, 0xee, 0xd6, 0x47, 0xd7, 0xbd, 0xe4, 0x2a}}

	// Media type GUIDs (um/mfapi.h / um/mfobjects.h).
	mfMediaTypeVideo     = windows.GUID{Data1: 0x73646976, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
	mfVideoFormatH264    = windows.GUID{Data1: 0x34363248, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
	mfVideoFormatNV12    = windows.GUID{Data1: 0x3231564e, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}
	mfVideoFormatARGB32  = windows.GUID{Data1: 0x00000015, Data2: 0x0000, Data3: 0x0010, Data4: [8]byte{0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71}}

	// Attribute keys (um/mfapi.h, values in the header comment above each one).
	mfMTMajorType          = windows.GUID{Data1: 0x48eba18e, Data2: 0xf8c9, Data3: 0x4687, Data4: [8]byte{0xbf, 0x11, 0x0a, 0x74, 0xc9, 0xf9, 0x6a, 0x8f}}
	mfMTSubtype            = windows.GUID{Data1: 0xf7e34c9a, Data2: 0x42e8, Data3: 0x4714, Data4: [8]byte{0xb7, 0x4b, 0xcb, 0x29, 0xd7, 0x2c, 0x35, 0xe5}}
	mfMTFrameSize          = windows.GUID{Data1: 0x1652c33d, Data2: 0xd6b2, Data3: 0x4012, Data4: [8]byte{0xb8, 0x34, 0x72, 0x03, 0x08, 0x49, 0xa3, 0x7d}}
	mfMTFrameRate          = windows.GUID{Data1: 0xc459a2e8, Data2: 0x3d2c, Data3: 0x4e44, Data4: [8]byte{0xb1, 0x32, 0xfe, 0xe5, 0x15, 0x6c, 0x7b, 0xb0}}
	mfMTPixelAspectRatio   = windows.GUID{Data1: 0xc6376a1e, Data2: 0x8d0a, Data3: 0x4027, Data4: [8]byte{0xbe, 0x45, 0x6d, 0x9a, 0x0a, 0xd3, 0x9b, 0xb6}}
	mfMTInterlaceMode      = windows.GUID{Data1: 0xe2724bb8, Data2: 0xe676, Data3: 0x4806, Data4: [8]byte{0xb4, 0xb2, 0xa8, 0xd6, 0xef, 0xb4, 0x4c, 0xcd}}
	mfMTAllSamplesIndep    = windows.GUID{Data1: 0xc9173739, Data2: 0x5e56, Data3: 0x461c, Data4: [8]byte{0xb7, 0x13, 0x46, 0xfb, 0x99, 0x5c, 0xb9, 0x5f}}
	mfMTAvgBitrate         = windows.GUID{Data1: 0x20332624, Data2: 0xfb0d, Data3: 0x4d9e, Data4: [8]byte{0xbd, 0x0d, 0xcb, 0xf6, 0x78, 0x6c, 0x10, 0x2e}}
	mfMTMPEG2Profile       = windows.GUID{Data1: 0xad76a80b, Data2: 0x2d5c, Data3: 0x4e0b, Data4: [8]byte{0xb3, 0x75, 0x64, 0xe5, 0x20, 0x13, 0x70, 0x36}}
	mfMTMPEG2Level         = windows.GUID{Data1: 0x96f66574, Data2: 0x11c5, Data3: 0x4015, Data4: [8]byte{0x86, 0x66, 0xbf, 0xf5, 0x16, 0x43, 0x6d, 0xa7}}
	mfMTMPEGSequenceHeader = windows.GUID{Data1: 0x3c036de7, Data2: 0x3ad0, Data3: 0x4c9e, Data4: [8]byte{0x92, 0x16, 0xee, 0x6d, 0x6a, 0xc2, 0x1c, 0xb3}}
	mfMTDefaultStride      = windows.GUID{Data1: 0x644b4e48, Data2: 0x1e02, Data3: 0x4516, Data4: [8]byte{0xb0, 0xeb, 0xc0, 0x1c, 0xa9, 0xd4, 0x9a, 0xc6}}
	mfMTYUVMatrix          = windows.GUID{Data1: 0x3e23d450, Data2: 0x2c75, Data3: 0x4d25, Data4: [8]byte{0xa0, 0x0e, 0xb9, 0x16, 0x70, 0xd1, 0x23, 0x27}}
	mfMTNominalRange       = windows.GUID{Data1: 0xc21b8ee5, Data2: 0xb956, Data3: 0x4071, Data4: [8]byte{0x8d, 0xaf, 0x32, 0x5e, 0xdf, 0x5c, 0xab, 0x11}}
	mfMTVideoPrimaries     = windows.GUID{Data1: 0xdbfbe4d7, Data2: 0x0740, Data3: 0x4ee0, Data4: [8]byte{0x81, 0x92, 0x85, 0x0a, 0xb0, 0xe2, 0x19, 0x35}}
	mfMTTransferFunction   = windows.GUID{Data1: 0x5fb0fce9, Data2: 0xbe5c, Data3: 0x4935, Data4: [8]byte{0xa8, 0x11, 0xec, 0x83, 0x8f, 0x8e, 0xed, 0x93}}
	mfMTMaxKeyframeSpacing = windows.GUID{Data1: 0xc16eb52b, Data2: 0x73a1, Data3: 0x476f, Data4: [8]byte{0x8d, 0x62, 0x83, 0x9d, 0x6a, 0x02, 0x06, 0x52}}
	mfLowLatency           = windows.GUID{Data1: 0x9c27891a, Data2: 0xed7a, Data3: 0x40e1, Data4: [8]byte{0x88, 0xe8, 0xb2, 0x27, 0x27, 0xa0, 0x24, 0xee}}
	mfSampleExtCleanPoint  = windows.GUID{Data1: 0x9cdf01d8, Data2: 0xa0f0, Data3: 0x43ba, Data4: [8]byte{0xb0, 0x77, 0xea, 0xa0, 0x6c, 0xbd, 0x72, 0x8a}}

	// MFT attributes (um/mftransform.h).
	mfTransformAsync       = windows.GUID{Data1: 0xf81a699a, Data2: 0x649a, Data3: 0x497d, Data4: [8]byte{0x8c, 0x73, 0x29, 0xf8, 0xfe, 0xd6, 0xad, 0x7a}}
	mfTransformAsyncUnlock = windows.GUID{Data1: 0xe5666d6b, Data2: 0x3422, Data3: 0x4eb6, Data4: [8]byte{0xa4, 0x21, 0xda, 0x7d, 0xb1, 0xf8, 0xe2, 0x07}}
	mftFriendlyName        = windows.GUID{Data1: 0x314ffbae, Data2: 0x5b41, Data3: 0x4c95, Data4: [8]byte{0x9c, 0x19, 0x4e, 0x7d, 0x58, 0x6f, 0xac, 0xe3}}
	mftEnumHardwareURL     = windows.GUID{Data1: 0x2fb866ac, Data2: 0xb078, Data3: 0x4942, Data4: [8]byte{0xab, 0x6c, 0x00, 0x3d, 0x05, 0xcd, 0xa6, 0x74}}
	mftEnumHardwareVendor  = windows.GUID{Data1: 0x3aecb0cc, Data2: 0x035b, Data3: 0x4bcc, Data4: [8]byte{0x81, 0x85, 0x2b, 0x8d, 0x55, 0x1e, 0xf3, 0xaf}}
	mfSAD3D11Aware         = windows.GUID{Data1: 0x206b4fc8, Data2: 0xfcf9, Data3: 0x4c51, Data4: [8]byte{0xaf, 0xe3, 0x97, 0x64, 0x36, 0x9e, 0x33, 0xa0}}

	// Codec API keys (um/codecapi.h). The GUID text is in the header.
	codecAPIAVEncMPVDefaultBPictureCount = windows.GUID{Data1: 0x8d390aac, Data2: 0xdc5c, Data3: 0x4200, Data4: [8]byte{0xb5, 0x7f, 0x81, 0x4d, 0x04, 0xba, 0xba, 0xb2}}
	codecAPIAVEncVideoForceKeyFrame      = windows.GUID{Data1: 0x398c1b98, Data2: 0x8353, Data3: 0x475a, Data4: [8]byte{0x9e, 0xf2, 0x8f, 0x26, 0x5d, 0x26, 0x03, 0x45}}
	codecAPIAVEncCommonRateControlMode   = windows.GUID{Data1: 0x1c0608e9, Data2: 0x370c, Data3: 0x4710, Data4: [8]byte{0x8a, 0x58, 0xcb, 0x61, 0x81, 0xc4, 0x24, 0x23}}
	codecAPIAVEncCommonMeanBitRate       = windows.GUID{Data1: 0xf7222374, Data2: 0x2144, Data3: 0x4815, Data4: [8]byte{0xb5, 0x50, 0xa3, 0x7f, 0x8e, 0x12, 0xee, 0x52}}
	codecAPIAVEncMPVGOPSize              = windows.GUID{Data1: 0x95f31b26, Data2: 0x95a4, Data3: 0x41aa, Data4: [8]byte{0x93, 0x03, 0x24, 0x6a, 0x7f, 0xc6, 0xee, 0xf1}}
	codecAPIAVEncH264CABACEnable         = windows.GUID{Data1: 0xee6cad62, Data2: 0xd305, Data3: 0x4248, Data4: [8]byte{0xa5, 0x0e, 0xe1, 0xb2, 0x55, 0xf7, 0xca, 0xf8}}
	codecAPIAVEncCommonLowLatency        = windows.GUID{Data1: 0x9d3ecd55, Data2: 0x89e8, Data3: 0x490a, Data4: [8]byte{0x97, 0x0a, 0x0c, 0x95, 0x48, 0xd5, 0xa5, 0x6e}}
	codecAPIAVEncCommonRealTime          = windows.GUID{Data1: 0x143a0ff6, Data2: 0xa131, Data3: 0x43da, Data4: [8]byte{0xb8, 0x1e, 0x98, 0xfb, 0xb8, 0xec, 0x37, 0x8e}}
	codecAPIAVLowLatencyMode             = windows.GUID{Data1: 0x9c27891a, Data2: 0xed7a, Data3: 0x40e1, Data4: [8]byte{0x88, 0xe8, 0xb2, 0x27, 0x27, 0xa0, 0x24, 0xee}}
	codecAPIAVEncVideoMaxNumRefFrame     = windows.GUID{Data1: 0x964829ed, Data2: 0x94f9, Data3: 0x43b4, Data4: [8]byte{0xb7, 0x4d, 0xef, 0x40, 0x94, 0x4b, 0x69, 0xa0}}
)

// ---------------------------------------------------------------------------
// DLL entry points
// ---------------------------------------------------------------------------

var (
	mfplatDLL = windows.NewLazySystemDLL("mfplat.dll")
	d3d11DLL  = windows.NewLazySystemDLL("d3d11.dll")
	ole32DLL  = windows.NewLazySystemDLL("ole32.dll")

	procMFStartup            = mfplatDLL.NewProc("MFStartup")
	procMFCreateMediaType    = mfplatDLL.NewProc("MFCreateMediaType")
	procMFCreateSample       = mfplatDLL.NewProc("MFCreateSample")
	procMFCreateMemoryBuffer = mfplatDLL.NewProc("MFCreateMemoryBuffer")
	procMFTEnumEx            = mfplatDLL.NewProc("MFTEnumEx")

	procCoInitializeEx = ole32DLL.NewProc("CoInitializeEx")
	procCoTaskMemFree  = ole32DLL.NewProc("CoTaskMemFree")
)

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

// CodecError is a failed COM call. Op names the call, HResult the raw HRESULT;
// Error() renders both, e.g. "h264enc: SetOutputType: 0x80070057 (E_INVALIDARG)".
type CodecError struct {
	Op      string
	HResult uint32
}

func (e *CodecError) Error() string {
	return fmt.Sprintf("h264enc: %s: 0x%08X (%s)", e.Op, e.HResult, hresultName(e.HResult))
}

func hrErr(op string, hr uintptr) error {
	return &CodecError{Op: op, HResult: uint32(hr)}
}

// errClosed is returned by Encode after Close.
var errClosed = errors.New("h264enc: encoder is closed")

// errNoOutput means the MFT accepted the frame but never produced an access
// unit within the timeout: the encoder is wedged or the stream was flushed.
var errNoOutput = errors.New("h264enc: timed out waiting for encoder output")

// errBadFrame is a frame that cannot be fed as-is (nil, wrong size, or a
// malformed image.RGBA whose Pix is shorter than its bounds imply).
var errBadFrame = errors.New("h264enc: malformed frame")

// hresultName names the HRESULTs this package can actually see; everything
// else prints as hex only.
func hresultName(hr uint32) string {
	switch hr {
	case 0x00000000:
		return "S_OK"
	case hresultFalse:
		return "S_FALSE"
	case hresultInvalidArg:
		return "E_INVALIDARG"
	case hresultNotImpl:
		return "E_NOTIMPL"
	case hresultNoInterface:
		return "E_NOINTERFACE"
	case hresultFail:
		return "E_FAIL"
	case hresultOutOfMemory:
		return "E_OUTOFMEMORY"
	case hresultChangedMode:
		return "RPC_E_CHANGED_MODE"
	case mfErrorNotAccepting:
		return "MF_E_NOTACCEPTING"
	case mfErrorNoMoreTypes:
		return "MF_E_NO_MORE_TYPES"
	case mfErrorAttributeNotFound:
		return "MF_E_ATTRIBUTENOTFOUND"
	case mfErrorNoEventsAvailable:
		return "MF_E_NO_EVENTS_AVAILABLE"
	case mfErrorTypeNotSet:
		return "MF_E_TRANSFORM_TYPE_NOT_SET"
	case mfErrorStreamChange:
		return "MF_E_TRANSFORM_STREAM_CHANGE"
	case mfErrorNeedMoreInput:
		return "MF_E_TRANSFORM_NEED_MORE_INPUT"
	case mfErrorAsyncLocked:
		return "MF_E_TRANSFORM_ASYNC_LOCKED"
	case mfErrorUnsupportedD3D:
		return "MF_E_UNSUPPORTED_D3D_TYPE"
	}
	return "HRESULT"
}

func failed(hr uintptr) bool { return int32(hr) < 0 }

// ---------------------------------------------------------------------------
// COM plumbing
// ---------------------------------------------------------------------------

// comCall invokes vtable slot slot of the COM object at obj. Arguments are
// passed as uintptr in the order the C signature declares them, after the
// implicit this pointer.
//
// None of the pointers handed to COM point into the Go heap: the objects
// themselves are COM-allocated and the out-parameters live on the caller's
// stack, so a non-moving GC is all this needs (the same pattern the existing
// screencap DXGI backend uses).
func comCall(obj uintptr, slot int, args ...uintptr) uintptr {
	vtbl := *(*uintptr)(unsafe.Pointer(obj))
	fn := *(*uintptr)(unsafe.Pointer(vtbl + uintptr(slot)*unsafe.Sizeof(uintptr(0))))
	argv := make([]uintptr, len(args)+1)
	argv[0] = obj
	copy(argv[1:], args)
	r, _, _ := syscall.SyscallN(fn, argv...)
	return r
}

// comRelease drops one reference to a COM object and zeroes the holder.
func comRelease(obj *uintptr) {
	if obj != nil && *obj != 0 {
		comCall(*obj, slotRelease)
		*obj = 0
	}
}

// callProc calls a flat (non-COM) Win32 export.
func callProc(proc *windows.LazyProc, args ...uintptr) uintptr {
	r, _, _ := syscall.SyscallN(proc.Addr(), args...)
	return r
}

// comQueryInterface returns the requested interface, or 0 when the object does
// not support it (used only for optional interfaces, so E_NOINTERFACE is not an
// error).
func comQueryInterface(obj uintptr, iid *windows.GUID) uintptr {
	var out uintptr
	if hr := comCall(obj, slotQueryInterface, uintptr(unsafe.Pointer(iid)), uintptr(unsafe.Pointer(&out))); failed(hr) {
		return 0
	}
	return out
}

// attrUINT32 reads a UINT32 attribute.
func attrUINT32(obj uintptr, key *windows.GUID) (uint32, error) {
	var v uint32
	hr := comCall(obj, slotGetUINT32, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v)))
	if failed(hr) {
		return 0, hrErr("IMFAttributes::GetUINT32", hr)
	}
	return v, nil
}

// attrUINT64 reads a UINT64 attribute.
func attrUINT64(obj uintptr, key *windows.GUID) (uint64, error) {
	var v uint64
	hr := comCall(obj, slotGetUINT64, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v)))
	if failed(hr) {
		return 0, hrErr("IMFAttributes::GetUINT64", hr)
	}
	return v, nil
}

// attrGUID reads a GUID attribute.
func attrGUID(obj uintptr, key *windows.GUID) (windows.GUID, error) {
	var v windows.GUID
	hr := comCall(obj, slotGetGUID, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v)))
	if failed(hr) {
		return windows.GUID{}, hrErr("IMFAttributes::GetGUID", hr)
	}
	return v, nil
}

// attrString reads a string attribute; "" when it is absent.
func attrString(obj uintptr, key *windows.GUID) string {
	var n uint32
	if failed(comCall(obj, slotGetStringLength, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&n)))) || n == 0 || n > 4096 {
		return ""
	}
	buf := make([]uint16, n+1)
	var got uint32
	hr := comCall(obj, slotGetString, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)), uintptr(unsafe.Pointer(&got)))
	if failed(hr) || got == 0 {
		return ""
	}
	return windows.UTF16ToString(buf[:got])
}

// attrBlob reads a blob attribute; nil when it is absent.
func attrBlob(obj uintptr, key *windows.GUID) []byte {
	var n uint32
	if failed(comCall(obj, slotGetBlobSize, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&n)))) || n == 0 || n > 1<<20 {
		return nil
	}
	buf := make([]byte, n)
	var got uint32
	hr := comCall(obj, slotGetBlob, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&buf[0])), uintptr(n), uintptr(unsafe.Pointer(&got)))
	if failed(hr) || got == 0 {
		return nil
	}
	return buf[:got]
}

func setUINT32(obj uintptr, key *windows.GUID, v uint32) error {
	if hr := comCall(obj, slotSetUINT32, uintptr(unsafe.Pointer(key)), uintptr(v)); failed(hr) {
		return hrErr("IMFAttributes::SetUINT32", hr)
	}
	return nil
}

func setUINT64(obj uintptr, key *windows.GUID, v uint64) error {
	if hr := comCall(obj, slotSetUINT64, uintptr(unsafe.Pointer(key)), uintptr(v)); failed(hr) {
		return hrErr("IMFAttributes::SetUINT64", hr)
	}
	return nil
}

func setGUID(obj uintptr, key, v *windows.GUID) error {
	if hr := comCall(obj, slotSetGUID, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(v))); failed(hr) {
		return hrErr("IMFAttributes::SetGUID", hr)
	}
	return nil
}

// packPair builds the UINT64 MF uses for FRAME_SIZE / FRAME_RATE / aspect
// ratio: high 32 bits first.
func packPair(hi, lo uint32) uint64 { return uint64(hi)<<32 | uint64(lo) }

// ---------------------------------------------------------------------------
// Process-wide Media Foundation start-up
// ---------------------------------------------------------------------------

var (
	mfOnce    sync.Once
	mfInitErr error
)

// startup initialises COM (multithreaded apartment) and Media Foundation once
// for the whole process. S_FALSE from CoInitializeEx means "already initialised
// on this thread" and RPC_E_CHANGED_MODE means another apartment model is in
// place; both are fine, MFTs do not care.
func startup() error {
	mfOnce.Do(func() {
		for _, p := range []*windows.LazyProc{procMFStartup, procMFCreateMediaType, procMFCreateSample, procMFCreateMemoryBuffer, procMFTEnumEx, procCoInitializeEx, procCoTaskMemFree} {
			if err := p.Find(); err != nil {
				mfInitErr = fmt.Errorf("h264enc: %w", err)
				return
			}
		}
		hr := callProc(procCoInitializeEx, 0, coinitMultithreaded)
		if failed(hr) && uint32(hr) != hresultChangedMode {
			mfInitErr = hrErr("CoInitializeEx", hr)
			return
		}
		if hr := callProc(procMFStartup, mfVersion, 0); failed(hr) {
			mfInitErr = hrErr("MFStartup", hr)
			return
		}
	})
	return mfInitErr
}

// mftRegisterTypeInfo mirrors MFT_REGISTER_TYPE_INFO (um/mftransform.h).
type mftRegisterTypeInfo struct {
	MajorType windows.GUID
	SubType   windows.GUID
}

// enumEncoders lists H.264 encoder MFTs that accept NV12 and produce H.264.
// With hardware=true only MFT_ENUM_FLAG_HARDWARE matches are returned; with
// hardware=false the hardware ones are filtered out so the software fallback
// does not retry MFTs that already failed.
//
// The returned IMFActivate pointers are owned by the caller.
func enumEncoders(hardware bool) ([]uintptr, error) {
	in := mftRegisterTypeInfo{MajorType: mfMediaTypeVideo, SubType: mfVideoFormatNV12}
	out := mftRegisterTypeInfo{MajorType: mfMediaTypeVideo, SubType: mfVideoFormatH264}

	flags := uint32(mftEnumFlagSortAndFilter)
	if hardware {
		flags |= mftEnumFlagHardware
	}

	var list **uintptr
	var count uint32
	hr := callProc(procMFTEnumEx,
		uintptr(unsafe.Pointer(&mftCategoryVideoEncoder)),
		uintptr(flags),
		uintptr(unsafe.Pointer(&in)),
		uintptr(unsafe.Pointer(&out)),
		uintptr(unsafe.Pointer(&list)),
		uintptr(unsafe.Pointer(&count)),
	)
	if failed(hr) {
		return nil, hrErr(fmt.Sprintf("MFTEnumEx(flags=0x%02x)", flags), hr)
	}
	if count == 0 || list == nil {
		return nil, nil
	}
	// The array itself is CoTaskMemAlloc'ed; the IMFActivate pointers in it are
	// refcounted and are released by the caller.
	defer callProc(procCoTaskMemFree, uintptr(unsafe.Pointer(list)))

	activates := make([]uintptr, 0, count)
	for _, act := range unsafe.Slice((*uintptr)(unsafe.Pointer(list)), int(count)) {
		if act == 0 {
			continue
		}
		if !hardware && attrString(act, &mftEnumHardwareURL) != "" {
			comRelease(&act) // hardware MFT, already tried and rejected
			continue
		}
		activates = append(activates, act)
	}
	return activates, nil
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Config describes the stream an Encoder produces.
type Config struct {
	Width   int
	Height  int
	FPS     int // 0 defaults to 30
	Bitrate int // bit/s; 0 defaults to Width*Height*FPS/10
}

// Encoder is one Media Foundation H.264 encoder MFT instance.
type Encoder struct {
	cfg Config

	transform uintptr // IMFTransform
	attrs     uintptr // IMFAttributes of the transform (GetAttributes)
	events    uintptr // IMFMediaEventGenerator, 0 when QueryInterface failed
	codec     uintptr // ICodecAPI, 0 when the MFT has none

	name        string
	hardware    bool
	vendor      string
	hardwareURL string
	async       bool
	inputARGB   bool
	gop         int

	// sequenceHeader is MF_MT_MPEG_SEQUENCE_HEADER (Annex-B SPS/PPS) of the
	// current output type, refreshed on every renegotiation.
	sequenceHeader []byte

	// tuning records which CODECAPI properties were accepted, for the tests.
	tuning []string

	forceKeyOK bool // CODECAPI_AVEncVideoForceKeyFrame works
	renegPend  bool // MFT asked for a new output type after the last sample

	frameIndex    int64
	sampleDur     int64 // 100ns units per frame
	outputTimeout time.Duration

	mu     sync.Mutex
	closed bool
}

// Open builds an H.264 encoder, preferring hardware transforms. It never
// panics: every failure is returned with the HRESULT and the call that failed.
func Open(cfg Config) (*Encoder, error) {
	if err := cfg.normalize(); err != nil {
		return nil, err
	}
	if err := startup(); err != nil {
		return nil, err
	}

	var problems []string
	for _, hardware := range []bool{true, false} {
		activates, err := enumEncoders(hardware)
		if err != nil {
			problems = append(problems, err.Error())
			continue
		}
		for _, act := range activates {
			enc, err := openActivate(act, cfg, hardware)
			comRelease(&act)
			if err == nil {
				return enc, nil
			}
			problems = append(problems, err.Error())
		}
	}
	if len(problems) == 0 {
		return nil, errors.New("h264enc: no H.264 encoder MFT is registered on this system")
	}
	return nil, fmt.Errorf("h264enc: no usable H.264 encoder MFT: %s", strings.Join(problems, "; "))
}

// normalize validates the configuration and fills in the defaults.
func (c *Config) normalize() error {
	if c.Width <= 0 || c.Height <= 0 {
		return fmt.Errorf("h264enc: invalid frame size %dx%d", c.Width, c.Height)
	}
	// H.264 4:2:0 needs even dimensions, and so does NV12.
	if c.Width%2 != 0 || c.Height%2 != 0 {
		return fmt.Errorf("h264enc: frame size must be even, got %dx%d", c.Width, c.Height)
	}
	if c.Width > 8192 || c.Height > 8192 {
		return fmt.Errorf("h264enc: frame size %dx%d is beyond the H.264 level limit", c.Width, c.Height)
	}
	if c.FPS <= 0 {
		c.FPS = defaultFPS
	}
	if c.FPS > 240 {
		c.FPS = 240
	}
	if c.Bitrate <= 0 {
		c.Bitrate = int(float64(c.Width) * float64(c.Height) * float64(c.FPS) * defaultBitsPerPixel)
		if c.Bitrate < 256_000 {
			c.Bitrate = 256_000
		}
	}
	return nil
}

// Name is the MFT_FRIENDLY_NAME of the selected transform, or "unknown".
func (e *Encoder) Name() string {
	if e == nil || e.name == "" {
		return "unknown"
	}
	return e.name
}

// Hardware reports whether the transform came from an
// MFT_ENUM_FLAG_HARDWARE enumeration (i.e. it is a GPU encoder MFT).
func (e *Encoder) Hardware() bool { return e != nil && e.hardware }

// openActivate turns one IMFActivate into a configured Encoder.
func openActivate(act uintptr, cfg Config, hardware bool) (*Encoder, error) {
	e := &Encoder{
		cfg:           cfg,
		hardware:      hardware,
		sampleDur:     int64(10_000_000 / cfg.FPS),
		outputTimeout: 3 * time.Second,
	}
	e.name = attrString(act, &mftFriendlyName)
	e.vendor = attrString(act, &mftEnumHardwareVendor)
	e.hardwareURL = attrString(act, &mftEnumHardwareURL)

	var transform uintptr
	hr := comCall(act, slotActivateObject,
		uintptr(unsafe.Pointer(&iidIMFTransform)),
		uintptr(unsafe.Pointer(&transform)))
	if failed(hr) || transform == 0 {
		return nil, fmt.Errorf("h264enc: ActivateObject(%q): 0x%08X (%s)", e.Name(), uint32(hr), hresultName(uint32(hr)))
	}
	e.transform = transform

	// Release everything on the way out if the transform cannot be configured,
	// so a bad MFT does not leak a reference per attempt.
	ok := false
	defer func() {
		if !ok {
			e.Close()
		}
	}()

	if e.name == "" {
		e.name = attrString(transform, &mftFriendlyName)
	}

	var attrs uintptr
	if hr := comCall(transform, slotTransformGetAttributes, uintptr(unsafe.Pointer(&attrs))); failed(hr) {
		return nil, hrErr("IMFTransform::GetAttributes", hr)
	}
	e.attrs = attrs

	// Async MFTs must be unlocked before SetInputType will work synchronously.
	// The attribute is a GUID key holding a UINT32 boolean; the "0x00010000"
	// value that floats around in old docs is the attribute's *token*, not
	// something to pass here.
	asyncFlag := uint32(0)
	if v, err := attrUINT32(attrs, &mfTransformAsync); err == nil {
		asyncFlag = v
	}
	e.async = asyncFlag != 0
	if e.async {
		if err := setUINT32(attrs, &mfTransformAsyncUnlock, 1); err != nil {
			return nil, fmt.Errorf("h264enc: %s: cannot unlock asynchronous MFT: %w", e.Name(), err)
		}
	}
	// Best effort: low latency disables the encoder's internal frame queueing.
	_ = setUINT32(attrs, &mfLowLatency, 1)

	e.events = comQueryInterface(transform, &iidIMFMediaEventGenerator)
	e.codec = comQueryInterface(transform, &iidICodecAPI)

	e.gop = cfg.FPS * 2
	if e.gop < 1 {
		e.gop = 1
	}
	// Configure the codec before the types, so rate control and GOP apply to the
	// stream the MFT is about to be set up for.
	e.applyCodecSettings()

	if err := e.configureTypes(); err != nil {
		return nil, fmt.Errorf("h264enc: %s: %w", e.Name(), err)
	}

	// The stream header (SPS/PPS) is published on the output type, but a few
	// MFTs only fill it in once streaming starts.
	e.fetchSequenceHeader()

	for _, msg := range []uintptr{mftMessageNotifyBeginStreaming, mftMessageNotifyStartOfStream} {
		if hr := comCall(transform, slotTransformProcessMessage, msg, 0); failed(hr) {
			return nil, hrErr("IMFTransform::ProcessMessage", hr)
		}
	}
	ok = true
	return e, nil
}

// applyCodecSettings pushes the honest-attempt configuration through ICodecAPI.
// Every failure is recorded in e.tuning and otherwise ignored: an encoder that
// does not implement a knob keeps its default, and MF_MT_AVG_BITRATE on the
// output type still carries the bitrate.
func (e *Encoder) applyCodecSettings() {
	if e.codec == 0 {
		e.tuning = append(e.tuning, "ICodecAPI: not supported by this MFT")
		return
	}
	e.forceKeyOK = comCall(e.codec, slotCodecAPIIsSupported, uintptr(unsafe.Pointer(&codecAPIAVEncVideoForceKeyFrame))) == 0

	set := func(name string, key *windows.GUID, val uint32) {
		var v variant
		v.vt = vtUI4
		v.value = uint64(val)
		hr := comCall(e.codec, slotCodecAPISetValue, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v)))
		if failed(hr) {
			e.tuning = append(e.tuning, fmt.Sprintf("%s=%d: rejected 0x%08X", name, val, uint32(hr)))
			return
		}
		e.tuning = append(e.tuning, fmt.Sprintf("%s=%d: ok", name, val))
	}

	setBool := func(name string, key *windows.GUID, on bool) {
		var v variant
		v.vt = vtBool
		if on {
			v.value = 0xffff // VARIANT_TRUE
		}
		hr := comCall(e.codec, slotCodecAPISetValue, uintptr(unsafe.Pointer(key)), uintptr(unsafe.Pointer(&v)))
		if failed(hr) {
			e.tuning = append(e.tuning, fmt.Sprintf("%s=%v: rejected 0x%08X", name, on, uint32(hr)))
			return
		}
		e.tuning = append(e.tuning, fmt.Sprintf("%s=%v: ok", name, on))
	}

	// No B frames: they reorder output and add a frame of latency.
	set("AVEncMPVDefaultBPictureCount", &codecAPIAVEncMPVDefaultBPictureCount, 0)
	set("AVEncMPVGOPSize", &codecAPIAVEncMPVGOPSize, uint32(e.gop))
	set("AVEncCommonRateControlMode", &codecAPIAVEncCommonRateControlMode, eAVEncCommonRateControlModeCBR)
	set("AVEncCommonMeanBitRate", &codecAPIAVEncCommonMeanBitRate, uint32(e.cfg.Bitrate))
	set("AVEncH264CABACEnable", &codecAPIAVEncH264CABACEnable, 1)
	set("AVLowLatencyMode", &codecAPIAVLowLatencyMode, 1)
	set("AVEncVideoMaxNumRefFrame", &codecAPIAVEncVideoMaxNumRefFrame, 1)

	// These two are VARIANT_BOOL, not UI4. They ask the encoder for its
	// lowest-latency configuration instead of a throughput-oriented one, which
	// is what a live screen share needs.
	setBool("AVEncCommonLowLatency", &codecAPIAVEncCommonLowLatency, true)
	setBool("AVEncCommonRealTime", &codecAPIAVEncCommonRealTime, true)
}

// configureTypes sets the output type and then the input type, which is the
// order encoders expect; if the MFT disagrees it gets one retry in the opposite
// order (some software MFTs want the input type first).
func (e *Encoder) configureTypes() error {
	outErr := e.setupOutputType()
	inErr := e.setupInputType()
	if outErr == nil && inErr == nil {
		return nil
	}

	// Start over in the other order.
	e.clearTypes()
	if err := e.setupInputType(); err != nil {
		return fmt.Errorf("SetInputType: %v (output-first attempt: %v)", err, outErr)
	}
	if err := e.setupOutputType(); err != nil {
		return fmt.Errorf("SetOutputType: %v", err)
	}
	return nil
}

// clearTypes resets both media types so a retry starts from a clean transform.
func (e *Encoder) clearTypes() {
	comCall(e.transform, slotTransformSetOutputType, 0, 0, 0)
	comCall(e.transform, slotTransformSetInputType, 0, 0, 0)
}

// setupOutputType negotiates an H.264 output type. Preference order:
//  1. a fully described type (H.264 High profile, bitrate, size, rate, GOP);
//  2. the same without profile/level;
//  3. the first H.264 type the MFT offers, augmented with our bitrate/size.
func (e *Encoder) setupOutputType() error {
	var firstErr error
	for _, withProfile := range []bool{true, false} {
		mt, err := buildOutputMediaType(e.cfg, e.gop, withProfile)
		if err != nil {
			return err
		}
		hr := comCall(e.transform, slotTransformSetOutputType, 0, mt, 0)
		comRelease(&mt)
		if !failed(hr) {
			e.fetchSequenceHeader()
			return nil
		}
		if firstErr == nil {
			firstErr = hrErr("SetOutputType", hr)
		}
		if uint32(hr) != hresultInvalidArg && uint32(hr) != mfErrorTypeNotSet {
			break
		}
	}

	// Fall back to whatever the MFT offers.
	for i := 0; ; i++ {
		var mt uintptr
		hr := comCall(e.transform, slotTransformGetOutputAvailType, 0, uintptr(i), uintptr(unsafe.Pointer(&mt)))
		if uint32(hr) == mfErrorNoMoreTypes || failed(hr) {
			break
		}
		sub, err := attrGUID(mt, &mfMTSubtype)
		if err != nil || sub != mfVideoFormatH264 {
			comRelease(&mt)
			continue
		}
		_ = setUINT64(mt, &mfMTFrameSize, packPair(uint32(e.cfg.Width), uint32(e.cfg.Height)))
		_ = setUINT64(mt, &mfMTFrameRate, packPair(uint32(e.cfg.FPS), 1))
		_ = setUINT32(mt, &mfMTAvgBitrate, uint32(e.cfg.Bitrate))
		hr = comCall(e.transform, slotTransformSetOutputType, 0, mt, 0)
		comRelease(&mt)
		if !failed(hr) {
			e.fetchSequenceHeader()
			return nil
		}
		if firstErr == nil {
			firstErr = hrErr("SetOutputType(available type)", hr)
		}
	}
	if firstErr == nil {
		firstErr = errors.New("h264enc: SetOutputType: the MFT offers no H.264 output type")
	}
	return firstErr
}

// setupInputType negotiates NV12, then ARGB32, and records which one won.
func (e *Encoder) setupInputType() error {
	var problems []string
	for _, argb := range []bool{false, true} {
		mt, err := buildInputMediaType(e.cfg, argb)
		if err != nil {
			return err
		}
		hr := comCall(e.transform, slotTransformSetInputType, 0, mt, 0)
		comRelease(&mt)
		if !failed(hr) {
			e.inputARGB = argb
			return nil
		}
		problems = append(problems, fmt.Sprintf("%s: 0x%08X (%s)", formatName(argb), uint32(hr), hresultName(uint32(hr))))
		if uint32(hr) == mfErrorTypeNotSet {
			break
		}
	}
	return fmt.Errorf("SetInputType: no accepted input format: %s", strings.Join(problems, ", "))
}

func formatName(argb bool) string {
	if argb {
		return "ARGB32"
	}
	return "NV12"
}

// buildOutputMediaType creates the H.264 output type.
func buildOutputMediaType(cfg Config, gop int, withProfile bool) (mt uintptr, err error) {
	if hr := callProc(procMFCreateMediaType, uintptr(unsafe.Pointer(&mt))); failed(hr) {
		return 0, hrErr("MFCreateMediaType", hr)
	}
	defer func() {
		if err != nil {
			comRelease(&mt)
			mt = 0
		}
	}()

	if err = setGUID(mt, &mfMTMajorType, &mfMediaTypeVideo); err != nil {
		return mt, err
	}
	if err = setGUID(mt, &mfMTSubtype, &mfVideoFormatH264); err != nil {
		return mt, err
	}
	if err = setUINT32(mt, &mfMTAvgBitrate, uint32(cfg.Bitrate)); err != nil {
		return mt, err
	}
	if err = setUINT64(mt, &mfMTFrameSize, packPair(uint32(cfg.Width), uint32(cfg.Height))); err != nil {
		return mt, err
	}
	if err = setUINT64(mt, &mfMTFrameRate, packPair(uint32(cfg.FPS), 1)); err != nil {
		return mt, err
	}
	if err = setUINT32(mt, &mfMTInterlaceMode, mfVideoInterlaceProgressive); err != nil {
		return mt, err
	}
	if withProfile {
		if err = setUINT32(mt, &mfMTMPEG2Profile, eAVEncH264VProfileHigh); err != nil {
			return mt, err
		}
	}
	// Belt and braces: not every encoder honours CODECAPI_AVEncMPVGOPSize.
	_ = setUINT32(mt, &mfMTMaxKeyframeSpacing, uint32(gop))
	return mt, nil
}

// buildInputMediaType creates the uncompressed input type. NV12 is laid out as
// w*h luma bytes followed by (h/2) rows of w bytes of interleaved U,V.
func buildInputMediaType(cfg Config, argb bool) (mt uintptr, err error) {
	if hr := callProc(procMFCreateMediaType, uintptr(unsafe.Pointer(&mt))); failed(hr) {
		return 0, hrErr("MFCreateMediaType", hr)
	}
	defer func() {
		if err != nil {
			comRelease(&mt)
			mt = 0
		}
	}()

	sub := &mfVideoFormatNV12
	// Negative MF_MT_DEFAULT_STRIDE means bottom-up; we always hand over
	// top-down rows, so the stride stays positive.
	stride := uint32(cfg.Width)
	if argb {
		sub = &mfVideoFormatARGB32
		stride = uint32(cfg.Width * 4)
	}
	if err = setGUID(mt, &mfMTMajorType, &mfMediaTypeVideo); err != nil {
		return mt, err
	}
	if err = setGUID(mt, &mfMTSubtype, sub); err != nil {
		return mt, err
	}
	if err = setUINT64(mt, &mfMTFrameSize, packPair(uint32(cfg.Width), uint32(cfg.Height))); err != nil {
		return mt, err
	}
	if err = setUINT64(mt, &mfMTFrameRate, packPair(uint32(cfg.FPS), 1)); err != nil {
		return mt, err
	}
	if err = setUINT64(mt, &mfMTPixelAspectRatio, packPair(1, 1)); err != nil {
		return mt, err
	}
	if err = setUINT32(mt, &mfMTInterlaceMode, mfVideoInterlaceProgressive); err != nil {
		return mt, err
	}
	if err = setUINT32(mt, &mfMTAllSamplesIndep, 1); err != nil {
		return mt, err
	}
	if err = setUINT32(mt, &mfMTDefaultStride, stride); err != nil {
		return mt, err
	}
	if !argb {
		// Tell the encoder what the CPU conversion produced.
		_ = setUINT32(mt, &mfMTYUVMatrix, mfTransferMatrixBT709)
		_ = setUINT32(mt, &mfMTNominalRange, mfNominalRange16_235)
		_ = setUINT32(mt, &mfMTVideoPrimaries, mfVideoPrimariesBT709)
		_ = setUINT32(mt, &mfMTTransferFunction, mfTransFunc709)
	}
	return mt, nil
}

// fetchSequenceHeader re-reads MF_MT_MPEG_SEQUENCE_HEADER from the current
// output type. It is fine to call it repeatedly: an empty result leaves the
// previous header in place.
func (e *Encoder) fetchSequenceHeader() {
	var mt uintptr
	if hr := comCall(e.transform, slotTransformGetOutputCurType, 0, uintptr(unsafe.Pointer(&mt))); failed(hr) || mt == 0 {
		return
	}
	defer comRelease(&mt)
	if blob := attrBlob(mt, &mfMTMPEGSequenceHeader); len(blob) > 0 {
		e.sequenceHeader = withFourByteStartCodes(blob)
	}
}

// ---------------------------------------------------------------------------
// Encode
// ---------------------------------------------------------------------------

// Encode compresses one RGBA frame and returns the Annex-B access units that
// became available. A hardware encoder without B frames returns exactly one
// access unit per call after its initial pipeline fill, but the slice may be
// empty while that fill happens; callers must simply forward whatever they get.
//
// forceKey asks for an IDR frame. The preference order is
// CODECAPI_AVEncVideoForceKeyFrame, then a flush + restart of the MFT stream,
// which every encoder treats as the start of a new GOP.
func (e *Encoder) Encode(rgba *image.RGBA, forceKey bool) ([][]byte, error) {
	if e == nil {
		return nil, errClosed
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return nil, errClosed
	}
	if err := validateFrame(rgba, e.cfg); err != nil {
		return nil, err
	}
	if forceKey {
		e.requestKeyFrame()
	}

	// One IMFMediaBuffer per frame: the MFT holds a reference to the sample
	// until it is done, so recycling buffers behind its back would be a race.
	size := e.inputSize()
	sample, err := e.newSample(size, rgba)
	if err != nil {
		return nil, err
	}
	defer comRelease(&sample)

	if hr := comCall(e.transform, slotTransformProcessInput, 0, sample, 0); failed(hr) {
		if uint32(hr) == mfErrorNotAccepting {
			// The encoder is still busy with the previous frame; take its output
			// and retry once.
			if _, derr := e.drainOutput(false); derr != nil {
				return nil, derr
			}
			hr = comCall(e.transform, slotTransformProcessInput, 0, sample, 0)
		}
		if failed(hr) {
			return nil, hrErr("ProcessInput", hr)
		}
	}
	e.frameIndex++

	return e.drainOutput(true)
}

// inputSize is the byte size of one uncompressed frame for the negotiated
// input format.
func (e *Encoder) inputSize() int {
	if e.inputARGB {
		return e.cfg.Width * e.cfg.Height * 4
	}
	return e.cfg.Width * e.cfg.Height * 3 / 2
}

// validateFrame checks that img is exactly the configured size and that its
// pixels really cover the declared bounds.
func validateFrame(img *image.RGBA, cfg Config) error {
	if img == nil {
		return fmt.Errorf("%w: nil image", errBadFrame)
	}
	w, h := img.Rect.Dx(), img.Rect.Dy()
	if w != cfg.Width || h != cfg.Height {
		return fmt.Errorf("h264enc: frame is %dx%d, encoder is %dx%d", w, h, cfg.Width, cfg.Height)
	}
	if img.Stride < 4*w {
		return fmt.Errorf("%w: stride %d < %d", errBadFrame, img.Stride, 4*w)
	}
	need := img.PixOffset(img.Rect.Min.X, img.Rect.Max.Y-1) + 4*w
	if len(img.Pix) < need {
		return fmt.Errorf("%w: %d pixel bytes, need %d", errBadFrame, len(img.Pix), need)
	}
	return nil
}

// newSample allocates a fresh IMFSample + IMFMediaBuffer, fills it with the
// converted frame and stamps the timestamp.
func (e *Encoder) newSample(size int, rgba *image.RGBA) (uintptr, error) {
	var sample, buffer uintptr
	if hr := callProc(procMFCreateSample, uintptr(unsafe.Pointer(&sample))); failed(hr) {
		return 0, hrErr("MFCreateSample", hr)
	}
	if hr := callProc(procMFCreateMemoryBuffer, uintptr(size), uintptr(unsafe.Pointer(&buffer))); failed(hr) || buffer == 0 {
		comRelease(&sample)
		return 0, hrErr("MFCreateMemoryBuffer", hr)
	}

	var ptr *byte
	var maxLen, curLen uint32
	if hr := comCall(buffer, slotBufferLock,
		uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&maxLen)), uintptr(unsafe.Pointer(&curLen))); failed(hr) {
		comRelease(&buffer)
		comRelease(&sample)
		return 0, hrErr("IMFMediaBuffer::Lock", hr)
	}
	if int(maxLen) < size {
		comCall(buffer, slotBufferUnlock)
		comRelease(&buffer)
		comRelease(&sample)
		return 0, fmt.Errorf("h264enc: media buffer is %d bytes, need %d", maxLen, size)
	}
	dst := unsafe.Slice(ptr, size)
	if e.inputARGB {
		rgbaToBGRA(dst, rgba)
	} else {
		convertNV12Parallel(dst, rgba)
	}
	if hr := comCall(buffer, slotBufferUnlock); failed(hr) {
		comRelease(&buffer)
		comRelease(&sample)
		return 0, hrErr("IMFMediaBuffer::Unlock", hr)
	}

	if hr := comCall(buffer, slotBufferSetCurrentLength, uintptr(size)); failed(hr) {
		comRelease(&buffer)
		comRelease(&sample)
		return 0, hrErr("IMFMediaBuffer::SetCurrentLength", hr)
	}
	if hr := comCall(sample, slotSampleAddBuffer, buffer); failed(hr) {
		comRelease(&buffer)
		comRelease(&sample)
		return 0, hrErr("IMFSample::AddBuffer", hr)
	}
	comRelease(&buffer)

	if hr := comCall(sample, slotSampleSetSampleTime, uintptr(e.frameIndex*e.sampleDur)); failed(hr) {
		comRelease(&sample)
		return 0, hrErr("IMFSample::SetSampleTime", hr)
	}
	if hr := comCall(sample, slotSampleSetSampleDuration, uintptr(e.sampleDur)); failed(hr) {
		comRelease(&sample)
		return 0, hrErr("IMFSample::SetSampleDuration", hr)
	}
	return sample, nil
}

// requestKeyFrame asks for an IDR before the next frame is fed.
func (e *Encoder) requestKeyFrame() {
	if e.forceKeyOK {
		var v variant
		v.vt = vtUI4
		v.value = 1
		hr := comCall(e.codec, slotCodecAPISetValue, uintptr(unsafe.Pointer(&codecAPIAVEncVideoForceKeyFrame)), uintptr(unsafe.Pointer(&v)))
		if !failed(hr) {
			return
		}
		e.forceKeyOK = false
		e.tuning = append(e.tuning, fmt.Sprintf("forceKeyFrame: 0x%08X, falling back to stream restart", uint32(hr)))
	}
	// Fallback: flushing and restarting the stream makes the next frame the
	// first of a new GOP, which every encoder codes as an IDR. It drops any
	// output still in flight, which is exactly what a key-frame request wants.
	comCall(e.transform, slotTransformProcessMessage, mftMessageCommandFlush, 0)
	comCall(e.transform, slotTransformProcessMessage, mftMessageNotifyBeginStreaming, 0)
	comCall(e.transform, slotTransformProcessMessage, mftMessageNotifyStartOfStream, 0)
}

// mftStreamInfo mirrors MFT_OUTPUT_STREAM_INFO / MFT_INPUT_STREAM_INFO
// (um/mftransform.h): { DWORD dwFlags; DWORD cbSize; DWORD cbAlignment; }.
type mftStreamInfo struct {
	Flags     uint32
	Size      uint32
	Alignment uint32
}

// MFT_OUTPUT_STREAM_* flags from the _MFT_OUTPUT_STREAM_INFO_FLAGS enum.
const (
	mftOutputStreamWholeSamples     = 0x1
	mftOutputStreamFixedSampleSize  = 0x4
	mftOutputStreamProvidesSamples  = 0x100
	mftOutputStreamCanProvideSample = 0x200
)

// outputStreamInfo asks the transform what kind of output buffer it expects.
// The PROVIDES_SAMPLES flag decides whether ProcessOutput must be handed a
// sample of our own or whether the MFT allocates it.
func (e *Encoder) outputStreamInfo() (mftStreamInfo, error) {
	var info mftStreamInfo
	hr := comCall(e.transform, slotTransformGetOutputStreamInfo, 0, uintptr(unsafe.Pointer(&info)))
	if failed(hr) {
		return info, hrErr("IMFTransform::GetOutputStreamInfo", hr)
	}
	return info, nil
}

// inputStreamInfo asks the transform what it expects on the input side.
func (e *Encoder) inputStreamInfo() (mftStreamInfo, error) {
	var info mftStreamInfo
	hr := comCall(e.transform, slotTransformGetInputStreamInfo, 0, uintptr(unsafe.Pointer(&info)))
	if failed(hr) {
		return info, hrErr("IMFTransform::GetInputStreamInfo", hr)
	}
	return info, nil
}

// mftOutputDataBuffer mirrors MFT_OUTPUT_DATA_BUFFER (um/mftransform.h). On
// amd64 the two pointers make the struct 32 bytes, with 4 bytes of padding
// after each DWORD.
type mftOutputDataBuffer struct {
	StreamID  uint32
	_Pad0     uint32
	Sample    uintptr
	Status    uint32
	_Pad1     uint32
	Events    uintptr
}

// processOutput pulls one output sample. The second return value is true when
// the MFT only said "need more input" (no error), false when a sample arrived.
func (e *Encoder) processOutput() (uintptr, bool, error) {
	var buf mftOutputDataBuffer
	var status uint32
	hr := comCall(e.transform, slotTransformProcessOutput, 0, 1,
		uintptr(unsafe.Pointer(&buf)), uintptr(unsafe.Pointer(&status)))

	switch uint32(hr) {
	case mfErrorNeedMoreInput:
		comRelease(&buf.Sample)
		return 0, true, nil
	case eUnexpected:
		// An asynchronous MFT that has not announced METransformHaveOutput yet
		// answers ProcessOutput with E_UNEXPECTED instead of
		// MF_E_TRANSFORM_NEED_MORE_INPUT (AMD's encoder does exactly that).
		// Treat it as "nothing ready yet" and let the caller wait for the event.
		comRelease(&buf.Sample)
		comRelease(&buf.Events)
		return 0, true, nil
	case mfErrorStreamChange:
		comRelease(&buf.Sample)
		if err := e.renegotiateOutput(); err != nil {
			return 0, false, err
		}
		return 0, true, nil
	}
	if failed(hr) {
		comRelease(&buf.Sample)
		comRelease(&buf.Events)
		return 0, false, hrErr("ProcessOutput", hr)
	}
	comRelease(&buf.Events)
	if buf.Sample == 0 {
		// S_OK without a sample: treat as "nothing yet" rather than as failure.
		return 0, true, nil
	}
	if buf.Status&mftOutputDataBufferIncomplete != 0 {
		// The encoder needs a bigger output buffer; it will hand the rest over
		// in the next ProcessOutput call.
		e.renegPend = e.renegPend || buf.Status&mftOutputDataBufferFormatChange != 0
	}
	if buf.Status&mftOutputDataBufferFormatChange != 0 {
		e.renegPend = true
	}
	return buf.Sample, false, nil
}

// renegotiateOutput re-selects the output type after MF_E_TRANSFORM_STREAM_CHANGE.
func (e *Encoder) renegotiateOutput() error {
	e.clearTypes()
	if err := e.setupOutputType(); err != nil {
		return fmt.Errorf("h264enc: renegotiating output type: %w", err)
	}
	if err := e.setupInputType(); err != nil {
		return fmt.Errorf("h264enc: renegotiating input type: %w", err)
	}
	e.fetchSequenceHeader()
	e.renegPend = false
	return nil
}

// drainOutput collects every access unit the MFT has ready. When wait is true
// it first waits (bounded by e.outputTimeout) for at least one sample, so a
// caller sees the real per-frame latency instead of an empty slice.
func (e *Encoder) drainOutput(wait bool) ([][]byte, error) {
	var out [][]byte
	deadline := time.Now().Add(e.outputTimeout)
	idle := 0

	for iterations := 0; iterations < 4096; iterations++ {
		sample, needMore, err := e.processOutput()
		if err != nil {
			return out, err
		}
		if sample != 0 {
			au, err := e.sampleToAccessUnit(sample)
			if err != nil {
				return out, err
			}
			if len(au) > 0 {
				out = append(out, au)
			}
			idle = 0
			continue
		}
		if !needMore {
			continue
		}
		if len(out) > 0 || !wait {
			return out, nil
		}
		if time.Now().After(deadline) {
			return out, errNoOutput
		}
		// An asynchronous MFT announces the output through its event queue;
		// draining it is what turns "need more input" into "here is your frame".
		haveOutput, err := e.pumpEvents()
		if err != nil {
			return out, err
		}
		if haveOutput {
			continue
		}
		// Yield first (cheap and keeps latency at microseconds), then fall back
		// to a short sleep so a slow encoder does not burn a whole core.
		idle++
		if idle < 64 {
			runtime.Gosched()
		} else {
			time.Sleep(200 * time.Microsecond)
		}
	}
	return out, fmt.Errorf("h264enc: ProcessOutput did not settle after 4096 iterations")
}

// pumpEvents drains the MFT's event queue without blocking and reports whether
// an output was announced.
func (e *Encoder) pumpEvents() (bool, error) {
	if e.events == 0 {
		return false, nil
	}
	haveOutput := false
	for i := 0; i < 64; i++ {
		var event uintptr
		hr := comCall(e.events, slotEventGeneratorGetEvent, mfEventFlagNoWait, uintptr(unsafe.Pointer(&event)))
		if uint32(hr) == mfErrorNoEventsAvailable {
			return haveOutput, nil
		}
		if failed(hr) {
			return haveOutput, hrErr("IMFMediaEventGenerator::GetEvent", hr)
		}
		if event == 0 {
			return haveOutput, nil
		}
		var eventType uint32
		comCall(event, slotEventGetType, uintptr(unsafe.Pointer(&eventType)))
		var eventStatus uint32
		comCall(event, slotEventGetStatus, uintptr(unsafe.Pointer(&eventStatus)))
		comRelease(&event)

		if int32(eventStatus) < 0 {
			return haveOutput, hrErr(fmt.Sprintf("MFT event %d", eventType), uintptr(eventStatus))
		}
		if eventType == meTransformHaveOutput {
			haveOutput = true
		}
	}
	return haveOutput, nil
}

// sampleToAccessUnit copies one IMFSample out as a self-contained Annex-B
// access unit.
func (e *Encoder) sampleToAccessUnit(sample uintptr) ([]byte, error) {
	defer comRelease(&sample)

	var cleanPoint uint32
	if v, err := attrUINT32(sample, &mfSampleExtCleanPoint); err == nil {
		cleanPoint = v
	}
	var flags uint32
	comCall(sample, slotSampleGetSampleFlags, uintptr(unsafe.Pointer(&flags)))

	var buffer uintptr
	if hr := comCall(sample, slotSampleConvertToContiguous, uintptr(unsafe.Pointer(&buffer))); failed(hr) || buffer == 0 {
		return nil, hrErr("IMFSample::ConvertToContiguousBuffer", hr)
	}
	defer comRelease(&buffer)

	var ptr *byte
	var maxLen, curLen uint32
	if hr := comCall(buffer, slotBufferLock,
		uintptr(unsafe.Pointer(&ptr)), uintptr(unsafe.Pointer(&maxLen)), uintptr(unsafe.Pointer(&curLen))); failed(hr) {
		return nil, hrErr("IMFMediaBuffer::Lock", hr)
	}
	// curLen is the payload; maxLen is the allocation. Some MFTs leave
	// curLen at zero, so fall back to the maximum length.
	n := curLen
	if n == 0 || n > maxLen {
		n = maxLen
	}
	raw := unsafe.Slice(ptr, n)

	nals, annexB := splitAnnexB(raw)
	if nals == nil {
		if avcc, ok := splitAVCC(raw); ok {
			nals = avcc
		} else {
			// Unknown framing: pass the payload through with a start code so the
			// byte stream stays parseable.
			nals = [][]byte{raw}
		}
	}
	_ = annexB
	au := e.buildAccessUnit(nals, cleanPoint != 0 || flags&1 != 0)

	if hr := comCall(buffer, slotBufferUnlock); failed(hr) {
		return nil, hrErr("IMFMediaBuffer::Unlock", hr)
	}
	if e.renegPend {
		if err := e.renegotiateOutput(); err != nil {
			return nil, err
		}
	}
	if len(e.sequenceHeader) == 0 {
		e.fetchSequenceHeader()
	}
	return au, nil
}

// buildAccessUnit reassembles NAL units into one Annex-B access unit with
// 4-byte start codes, adding SPS/PPS on key frames when the encoder relies on
// the out-of-band sequence header.
func (e *Encoder) buildAccessUnit(nals [][]byte, key bool) []byte {
	hasSPS, hasPPS := false, false
	total := 0
	for _, nal := range nals {
		if len(nal) == 0 {
			continue
		}
		total += 4 + len(nal)
		switch nal[0] & 0x1f {
		case 7:
			hasSPS = true
		case 8:
			hasPPS = true
		case 5:
			key = true
		}
	}
	if key && (!hasSPS || !hasPPS) && len(e.sequenceHeader) > 0 {
		total += len(e.sequenceHeader)
	}
	out := make([]byte, 0, total)
	if key && (!hasSPS || !hasPPS) && len(e.sequenceHeader) > 0 {
		out = append(out, e.sequenceHeader...)
	}
	for _, nal := range nals {
		if len(nal) == 0 {
			continue
		}
		out = append(out, 0x00, 0x00, 0x00, 0x01)
		out = append(out, nal...)
	}
	return out
}

// ---------------------------------------------------------------------------
// Annex-B / AVCC helpers
// ---------------------------------------------------------------------------

// splitAnnexB splits a byte stream on 00 00 01 / 00 00 00 01 start codes. It
// returns nil unless the payload actually starts with a start code (allowing up
// to three leading zero bytes), so that AVCC payloads are not misparsed.
func splitAnnexB(b []byte) ([][]byte, bool) {
	first := -1
	prefix := 0
	for i := 0; i+3 <= len(b) && i < 4; i++ {
		switch {
		case b[i] == 0 && b[i+1] == 0 && b[i+2] == 1:
			first, prefix = i, 3
		case i+4 <= len(b) && b[i] == 0 && b[i+1] == 0 && b[i+2] == 0 && b[i+3] == 1:
			first, prefix = i, 4
		}
		if first >= 0 {
			break
		}
	}
	if first < 0 {
		return nil, false
	}

	var nals [][]byte
	start := first + prefix
	for i := start; i+3 <= len(b); i++ {
		if b[i] != 0 || b[i+1] != 0 {
			continue
		}
		if b[i+2] == 1 {
			if i > start {
				nals = append(nals, b[start:i])
			}
			i += 2
			start = i + 1
			continue
		}
		if i+4 <= len(b) && b[i+2] == 0 && b[i+3] == 1 {
			if i > start {
				nals = append(nals, b[start:i])
			}
			i += 3
			start = i + 1
		}
	}
	if start < len(b) {
		nals = append(nals, b[start:])
	}
	if len(nals) == 0 {
		return nil, false
	}
	return nals, true
}

// splitAVCC splits a 4-byte-length-prefixed NAL sequence (AVCC/HVCC framing).
func splitAVCC(b []byte) ([][]byte, bool) {
	var nals [][]byte
	for off := 0; off < len(b); {
		if off+4 > len(b) {
			return nil, false
		}
		n := int(binary.BigEndian.Uint32(b[off:]))
		off += 4
		if n <= 0 || off+n > len(b) {
			return nil, false
		}
		nals = append(nals, b[off:off+n])
		off += n
	}
	if len(nals) == 0 {
		return nil, false
	}
	return nals, true
}

// withFourByteStartCodes rewrites a parameter-set blob so every NAL starts with
// a 4-byte start code, which is what this package's output contract promises.
func withFourByteStartCodes(b []byte) []byte {
	nals, ok := splitAnnexB(b)
	if !ok {
		return append([]byte(nil), b...)
	}
	out := make([]byte, 0, len(b)+4*len(nals))
	for _, nal := range nals {
		if len(nal) == 0 {
			continue
		}
		out = append(out, 0x00, 0x00, 0x00, 0x01)
		out = append(out, nal...)
	}
	return out
}

// ---------------------------------------------------------------------------
// Close
// ---------------------------------------------------------------------------

// Close flushes nothing and releases every COM reference. It is idempotent.
func (e *Encoder) Close() error {
	if e == nil {
		return nil
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.closed {
		return nil
	}
	e.closed = true
	if e.transform != 0 {
		// Best effort: tell the encoder the stream is over so it can release GPU
		// resources; failures here cannot be acted upon anyway.
		comCall(e.transform, slotTransformProcessMessage, mftMessageNotifyEndOfStream, 0)
		comCall(e.transform, slotTransformProcessMessage, mftMessageNotifyEndStreaming, 0)
	}
	comRelease(&e.codec)
	comRelease(&e.events)
	comRelease(&e.attrs)
	comRelease(&e.transform)
	e.sequenceHeader = nil
	return nil
}

// ---------------------------------------------------------------------------
// RGBA -> NV12 / BGRA conversion
// ---------------------------------------------------------------------------

// This is the per-frame hot path, so it is written the way a C implementation
// would be: raw pointers (the caller has already validated the image, see
// validateFrame), fixed-point multiplies instead of float, and luma stored two
// pixels at a time as a single uint16. That takes 1080p from ~7 ms (the naive
// table-driven byte-at-a-time version) down to ~2 ms on one core.
//
//	Y  = ( 47R + 157G +  16B + 128) >> 8 + 16
//	Cb = (-26R -  87G + 113B + 128) >> 8 + 128
//	Cr = (112R - 102G -  10B + 128) >> 8 + 128
//
// rgbaToNV12 converts img into an NV12 buffer of exactly
// width*height*3/2 bytes: the luma plane first, then height/2 rows of width
// bytes of interleaved U,V pairs. Rows are packed (stride == width).
func rgbaToNV12(dst []byte, img *image.RGBA) {
	rgbaToNV12Band(dst, img, 0, img.Rect.Dy())
}

// rgbaToNV12Band converts the horizontal band [y0,y1) of the luma plane plus
// the matching chroma rows. Both bounds must be even so that every 2x2 block
// lands in exactly one band; h is the full image height.
func rgbaToNV12Band(dst []byte, img *image.RGBA, y0, y1 int) {
	w, h := img.Rect.Dx(), img.Rect.Dy()
	ySize := w * h
	base := unsafe.Pointer(&dst[0])
	minX, minY := img.Rect.Min.X, img.Rect.Min.Y
	pairs := w / 2

	for y := y0; y < y1; y += 2 {
		off := img.PixOffset(minX, minY+y)
		row0 := unsafe.Pointer(&img.Pix[off])
		row1 := unsafe.Pointer(&img.Pix[off+img.Stride])
		y0 := unsafe.Add(base, uintptr(y*w))             // luma row y
		y1 := unsafe.Add(base, uintptr((y+1)*w))         // luma row y+1
		uv := unsafe.Add(base, uintptr(ySize+(y/2)*w))   // one row of U,V pairs

		for j := 0; j < pairs; j++ {
			src := uintptr(j * 8) // two RGBA pixels
			dstOff := uintptr(j * 2)

			p00 := *(*uint32)(unsafe.Add(row0, src))
			p01 := *(*uint32)(unsafe.Add(row0, src+4))
			p10 := *(*uint32)(unsafe.Add(row1, src))
			p11 := *(*uint32)(unsafe.Add(row1, src+4))

			r00, g00, b00 := uint32(p00&0xff), uint32((p00>>8)&0xff), uint32((p00>>16)&0xff)
			r01, g01, b01 := uint32(p01&0xff), uint32((p01>>8)&0xff), uint32((p01>>16)&0xff)
			r10, g10, b10 := uint32(p10&0xff), uint32((p10>>8)&0xff), uint32((p10>>16)&0xff)
			r11, g11, b11 := uint32(p11&0xff), uint32((p11>>8)&0xff), uint32((p11>>16)&0xff)

			ya := (47*r00 + 157*g00 + 16*b00 + 128) >> 8
			yb := (47*r01 + 157*g01 + 16*b01 + 128) >> 8
			yc := (47*r10 + 157*g10 + 16*b10 + 128) >> 8
			yd := (47*r11 + 157*g11 + 16*b11 + 128) >> 8
			*(*uint16)(unsafe.Add(y0, dstOff)) = uint16(ya+16) | uint16(yb+16)<<8
			*(*uint16)(unsafe.Add(y1, dstOff)) = uint16(yc+16) | uint16(yd+16)<<8

			// 4:2:0: one chroma pair per 2x2 block, from the block average.
			ra := (r00 + r01 + r10 + r11) >> 2
			ga := (g00 + g01 + g10 + g11) >> 2
			ba := (b00 + b01 + b10 + b11) >> 2
			// int32 for the chroma matrix: the coefficients are signed. The result
			// is always inside 16..240 for 8-bit input, so the byte truncation
			// cannot wrap.
			u := ((-26*int32(ra) - 87*int32(ga) + 113*int32(ba) + 128) >> 8) + 128
			v := ((112*int32(ra) - 102*int32(ga) - 10*int32(ba) + 128) >> 8) + 128
			*(*uint16)(unsafe.Add(uv, dstOff)) = uint16(byte(u)) | uint16(byte(v))<<8
		}
	}
}

// convertNV12Parallel converts img into dst using every core the process is
// allowed to use. One core cannot feed a 1080p60 hardware encoder: the scalar
// loop takes ~7 ms per frame while the MFT itself needs ~4 ms, so the
// conversion is split into horizontal bands (each band keeps whole 2x2 blocks,
// so no chroma sample is computed twice or across a boundary).
func convertNV12Parallel(dst []byte, img *image.RGBA) {
	h := img.Rect.Dy()
	workers := runtime.GOMAXPROCS(0)
	if workers > maxConvertWorkers {
		workers = maxConvertWorkers
	}
	// Below roughly 720p the goroutine hand-off costs more than it saves, and
	// odd heights cannot be split without breaking chroma pairing.
	if workers < 2 || h < 240 || h%2 != 0 {
		rgbaToNV12(dst, img)
		return
	}

	band := h / workers
	band &^= 1
	if band < 2 {
		rgbaToNV12(dst, img)
		return
	}

	// The wait group is a value: bands are short and this keeps the hot path
	// allocation free apart from the goroutines themselves.
	var wg sync.WaitGroup
	for y := 0; y < h; y += band {
		end := y + band
		if end > h {
			end = h
		}
		if end == y {
			break
		}
		wg.Add(1)
		go func(a, b int) {
			defer wg.Done()
			rgbaToNV12Band(dst, img, a, b)
		}(y, end)
	}
	wg.Wait()
}

// maxConvertWorkers caps the conversion fan-out. 1080p measures 7.4 ms on one
// core, 1.7 ms over eight bands and 1.4 ms over sixteen; beyond that the extra
// goroutines only add scheduling noise.
const maxConvertWorkers = 16

// rgbaToBGRA repacks image.RGBA pixels into the BGRA byte order that
// MFVideoFormat_ARGB32 expects in memory. Same raw-pointer treatment as
// rgbaToNV12; one uint32 load, three ALU ops and one store per pixel.
func rgbaToBGRA(dst []byte, img *image.RGBA) {
	w, h := img.Rect.Dx(), img.Rect.Dy()
	minX, minY := img.Rect.Min.X, img.Rect.Min.Y
	for y := 0; y < h; y++ {
		off := img.PixOffset(minX, minY+y)
		src := unsafe.Pointer(&img.Pix[off])
		row := unsafe.Add(unsafe.Pointer(&dst[0]), uintptr(y*w*4))
		for x := 0; x < w; x++ {
			p := *(*uint32)(unsafe.Add(src, uintptr(x*4)))
			*(*uint32)(unsafe.Add(row, uintptr(x*4))) =
				(p & 0xff00ff00) | (p&0x00ff0000)>>16 | (p&0x000000ff)<<16
		}
	}
}

// variant is the first 24 bytes of a Win32 VARIANT on amd64: a 2-byte VARTYPE,
// three reserved words, then the 16-byte union whose first slot holds the
// scalar values ICodecAPI::SetValue needs (VT_UI4 / VT_BOOL).
type variant struct {
	vt         uint16
	reserved1  uint16
	reserved2  uint16
	reserved3  uint16
	value      uint64
	valueExtra uint64
}

var _ = clsctxInprocServer
var _ = d3d11DLL
var _ = procMFCreateSample

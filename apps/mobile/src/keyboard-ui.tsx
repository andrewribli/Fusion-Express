import { useEffect, useState, type ReactNode } from "react";
import {
  InputAccessoryView,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/**
 * Custom ScreenHeader is a sibling above this KAV (not a nav header inside it),
 * and the app shell only applies the top safe-area edge — so iOS offset is 0.
 * Android relies on `softwareKeyboardLayoutMode: "resize"` in app.json.
 */
export const CHAT_KEYBOARD_OFFSET = 0;

/** Shared nativeID for decimal/number pads that lack a Return key on iOS. */
export const NUMBER_PAD_ACCESSORY_ID = "gracerun-number-pad-done";

type ScreenKeyboardAvoidProps = {
  children: ReactNode;
  className?: string;
  style?: StyleProp<ViewStyle>;
  /** Extra iOS offset when a fixed chrome sits above the avoiding view. */
  offset?: number;
};

/** Single keyboard avoider for chat + form screens. Do not nest. */
export function ScreenKeyboardAvoid({
  children,
  className,
  style,
  offset = CHAT_KEYBOARD_OFFSET,
}: ScreenKeyboardAvoidProps) {
  return (
    <KeyboardAvoidingView
      className={className}
      style={[{ flex: 1 }, style]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={Platform.OS === "ios" ? offset : 0}
    >
      {children}
    </KeyboardAvoidingView>
  );
}

type ComposerDockProps = {
  children: ReactNode;
  className?: string;
};

/**
 * Pins the chat composer above the home indicator when the keyboard is closed,
 * and sits flush on the keyboard when open (no double-lift / floating gap).
 */
export function ComposerDock({ children, className = "" }: ComposerDockProps) {
  const insets = useSafeAreaInsets();
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    const showEvt =
      Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const hideEvt =
      Platform.OS === "ios" ? "keyboardWillHide" : "keyboardDidHide";
    const show = Keyboard.addListener(showEvt, () => setKeyboardOpen(true));
    const hide = Keyboard.addListener(hideEvt, () => setKeyboardOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  return (
    <View
      className={className}
      style={{
        paddingBottom: keyboardOpen ? 0 : Math.max(insets.bottom, 0),
      }}
    >
      {children}
    </View>
  );
}

type SheetKeyboardAvoidProps = {
  children: ReactNode;
  className?: string;
  /** When true, wraps children in a ScrollView for taller sheets. */
  scroll?: boolean;
};

/**
 * Bottom-sheet / modal keyboard avoider. Keeps Cancel/Submit above the
 * keyboard on iOS; Android uses window resize from app.json.
 */
export function SheetKeyboardAvoid({
  children,
  className = "",
  scroll = true,
}: SheetKeyboardAvoidProps) {
  const insets = useSafeAreaInsets();
  const body = scroll ? (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      bounces={false}
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 12) }}
    >
      {children}
    </ScrollView>
  ) : (
    <View style={{ paddingBottom: Math.max(insets.bottom, 12) }}>{children}</View>
  );

  return (
    <KeyboardAvoidingView
      className={className}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={Platform.OS === "ios" ? 12 : 0}
      style={{ width: "100%" }}
    >
      {body}
    </KeyboardAvoidingView>
  );
}

/** iOS Done bar for number/decimal pads (no Return key). Mount once per screen. */
export function NumberPadDoneAccessory({
  nativeID = NUMBER_PAD_ACCESSORY_ID,
}: {
  nativeID?: string;
}) {
  if (Platform.OS !== "ios") return null;
  return (
    <InputAccessoryView nativeID={nativeID}>
      <View className="flex-row items-center justify-end border-t border-gray-200 bg-[#F2F2F7] px-3 py-2">
        <Pressable
          onPress={Keyboard.dismiss}
          hitSlop={12}
          accessibilityRole="button"
          accessibilityLabel="Dismiss keyboard"
        >
          <Text className="text-base font-semibold text-fusion">Done</Text>
        </Pressable>
      </View>
    </InputAccessoryView>
  );
}

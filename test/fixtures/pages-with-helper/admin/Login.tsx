import { ui } from '../shared/ui';

export default function Login(props: { error?: string }) {
    return <main style={ui.page}>Login {props.error ?? ''}</main>;
}
